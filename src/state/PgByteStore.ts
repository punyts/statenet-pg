import { createHash, randomUUID } from 'node:crypto';
import { BYTES_HASH, BYTES_HEAD, chunksOf, isBytesOwner } from '@punyts/state-sync/authority';
import type { ByteRange, ByteStore, BytesPut, StoredBytes } from '@punyts/state-sync/authority';
import type { Database, Queryable } from '../db/Database.js';
import { schemaLock } from '../db/schemaScope.js';

/** The bytes of one `stream_chunk` row (1 MiB) */
export const STREAM_CHUNK_BYTES = 1024 * 1024;

/** How many rows one read of a stream takes from the database at a time */
const ROWS_PER_READ = 4;

/** A stream's `stored_at` in whole milliseconds since the epoch, as SQL reads it */
const STORED_MS = 'floor(extract(epoch from stored_at) * 1000)::bigint';

/** `$4`, a time in whole milliseconds, as SQL writes a `stored_at` */
const AT_MS = "timestamptz 'epoch' + $4::bigint * interval '1 millisecond'";

class TooLarge extends Error {}

const checked = (owner: string, hash?: string): void => {
    if (!isBytesOwner(owner)) throw new Error('A byte owner is letters, digits, _ and -');
    if (hash !== undefined && !BYTES_HASH.test(hash)) throw new Error('A byte hash is 64 lower-case hex digits');
};

/** Joins chunks into rows of exactly `STREAM_CHUNK_BYTES` (the last one shorter) */
async function* rowsOf(content: AsyncIterable<Uint8Array>, onChunk: (chunk: Uint8Array) => void): AsyncIterable<Uint8Array> {
    let row = new Uint8Array(STREAM_CHUNK_BYTES);
    let filled = 0;
    for await (const chunk of content) {
        onChunk(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
            const taken = Math.min(STREAM_CHUNK_BYTES - filled, chunk.byteLength - offset);
            row.set(chunk.subarray(offset, offset + taken), filled);
            filled += taken;
            offset += taken;
            if (filled === STREAM_CHUNK_BYTES) {
                yield row;
                row = new Uint8Array(STREAM_CHUNK_BYTES);
                filled = 0;
            }
        }
    }
    if (filled > 0) yield row.subarray(0, filled);
}

/**
 * The warm byte store over Postgres (docs/design/statenet-media.md, "The node keeps the bytes in tiers"): `stream` holds
 * the size of each byte value by owner and hash and when it was stored, `stream_chunk` its bytes in 1 MiB rows (the
 * tables keep the names they had before byte values), both under one workspace's row-level security. A put
 * writes each row in a short statement of its own under a pending key (`pending-<started ms>-<uuid>`), so no
 * transaction stays open while the bytes arrive, and takes the hash in one transaction once every byte is in: a stream
 * is there whole or not at all. A put that fails removes its rows; one cut short by a crash is removed by `cleanUp`.
 * Two puts of the same bytes at once both answer stored, the later one as not created
 */
export class PgByteStore implements ByteStore {
    constructor(
        private readonly db: Database,
        private readonly workspaceId: string,
        private readonly now: () => number = Date.now
    ) {}

    private within<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
        return this.db.transaction(work, { workspaceIds: [this.workspaceId] });
    }

    async put(owner: string, content: AsyncIterable<Uint8Array> | Uint8Array, maxBytes: number): Promise<BytesPut> {
        checked(owner);
        const pending = `pending-${this.now()}-${randomUUID()}`;
        const hasher = createHash('sha256');
        const head = new Uint8Array(BYTES_HEAD);
        let headLength = 0;
        let size = 0;
        let n = 0;
        const onChunk = (chunk: Uint8Array): void => {
            size += chunk.byteLength;
            if (size > maxBytes) throw new TooLarge();
            if (headLength < BYTES_HEAD) {
                const part = chunk.subarray(0, BYTES_HEAD - headLength);
                head.set(part, headLength);
                headLength += part.byteLength;
            }
            hasher.update(chunk);
        };
        const dropPending = (): Promise<unknown> =>
            this.within((tx) => tx.query('DELETE FROM stream_chunk WHERE workspace_id = $1 AND owner = $2 AND hash = $3', [this.workspaceId, owner, pending])).catch(() => undefined);
        try {
            for await (const row of rowsOf(chunksOf(content), onChunk)) {
                const index = n++;
                await this.within((tx) =>
                    tx.query('INSERT INTO stream_chunk (workspace_id, owner, hash, n, bytes) VALUES ($1, $2, $3, $4, $5)', [this.workspaceId, owner, pending, index, Buffer.from(row.buffer, row.byteOffset, row.byteLength)])
                );
            }
        } catch (error) {
            await dropPending();
            if (error instanceof TooLarge) return { kind: 'too-large' };
            throw error;
        }
        if (size === 0) return { kind: 'empty' };
        const hash = hasher.digest('hex');
        const storedAt = this.now();
        try {
            const created = await this.within(async (tx) => {
                // a put of the same bytes that inserts first makes this one wait for its commit, then do nothing
                const inserted = await tx.query(`INSERT INTO stream (workspace_id, owner, hash, size, stored_at) VALUES ($1, $2, $3, $5, ${AT_MS}) ON CONFLICT (workspace_id, owner, hash) DO NOTHING`, [
                    this.workspaceId,
                    owner,
                    hash,
                    storedAt,
                    size
                ]);
                if ((inserted.rowCount ?? 0) > 0) {
                    await tx.query('UPDATE stream_chunk SET hash = $4 WHERE workspace_id = $1 AND owner = $2 AND hash = $3', [this.workspaceId, owner, pending, hash]);
                    return true;
                }
                await tx.query(`UPDATE stream SET stored_at = ${AT_MS} WHERE workspace_id = $1 AND owner = $2 AND hash = $3`, [this.workspaceId, owner, hash, storedAt]);
                await tx.query('DELETE FROM stream_chunk WHERE workspace_id = $1 AND owner = $2 AND hash = $3', [this.workspaceId, owner, pending]);
                return false;
            });
            return { kind: 'stored', hash, size, head: head.slice(0, headLength), created, storedAt };
        } catch (error) {
            await dropPending();
            throw error;
        }
    }

    async stat(owner: string, hash: string): Promise<StoredBytes | undefined> {
        checked(owner, hash);
        const rows = await this.within((tx) =>
            tx.query<{ size: string | number; stored: string | number }>(`SELECT size, ${STORED_MS} AS stored FROM stream WHERE workspace_id = $1 AND owner = $2 AND hash = $3`, [this.workspaceId, owner, hash])
        );
        const row = rows.rows[0];
        return row === undefined ? undefined : { hash, size: Number(row.size), storedAt: Number(row.stored) };
    }

    async open(owner: string, hash: string, range?: ByteRange): Promise<AsyncIterable<Uint8Array> | undefined> {
        const found = await this.stat(owner, hash);
        if (found === undefined) return undefined;
        const start = range?.start ?? 0;
        const end = Math.min(range?.end ?? found.size - 1, found.size - 1);
        const first = Math.floor(start / STREAM_CHUNK_BYTES);
        const last = Math.floor(end / STREAM_CHUNK_BYTES);
        const read = (from: number, to: number) =>
            this.within((tx) =>
                tx.query<{ n: number; bytes: Buffer }>('SELECT n, bytes FROM stream_chunk WHERE workspace_id = $1 AND owner = $2 AND hash = $3 AND n BETWEEN $4 AND $5 ORDER BY n', [this.workspaceId, owner, hash, from, to])
            );
        return (async function* () {
            for (let from = first; from <= last; from += ROWS_PER_READ) {
                const rows = await read(from, Math.min(from + ROWS_PER_READ - 1, last));
                for (const row of rows.rows) {
                    const offset = row.n * STREAM_CHUNK_BYTES;
                    const bytes = new Uint8Array(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
                    yield bytes.subarray(Math.max(0, start - offset), Math.min(bytes.byteLength, end - offset + 1));
                }
            }
        })();
    }

    async remove(owner: string, hash: string, storedAtMost?: number): Promise<boolean> {
        checked(owner, hash);
        return this.within(async (tx) => {
            // only while not stored again since: a put of the same bytes after the caller looked keeps them
            const removed = await tx.query(`DELETE FROM stream WHERE workspace_id = $1 AND owner = $2 AND hash = $3 AND ($4::bigint IS NULL OR ${STORED_MS} <= $4::bigint)`, [
                this.workspaceId,
                owner,
                hash,
                storedAtMost ?? null
            ]);
            if ((removed.rowCount ?? 0) === 0) return false;
            await tx.query('DELETE FROM stream_chunk WHERE workspace_id = $1 AND owner = $2 AND hash = $3', [this.workspaceId, owner, hash]);
            return true;
        });
    }

    async list(owner: string): Promise<readonly StoredBytes[]> {
        checked(owner);
        const rows = await this.within((tx) =>
            tx.query<{ hash: string; size: string | number; stored: string | number }>(`SELECT hash, size, ${STORED_MS} AS stored FROM stream WHERE workspace_id = $1 AND owner = $2 ORDER BY hash`, [this.workspaceId, owner])
        );
        return rows.rows.map((row) => ({ hash: row.hash, size: Number(row.size), storedAt: Number(row.stored) }));
    }

    async cleanUp(owner: string, before: number): Promise<number> {
        checked(owner);
        const removed = await this.within((tx) =>
            tx.query("DELETE FROM stream_chunk WHERE workspace_id = $1 AND owner = $2 AND hash LIKE 'pending-%' AND split_part(hash, '-', 2)::bigint < $3::bigint", [this.workspaceId, owner, before])
        );
        return removed.rowCount ?? 0;
    }

    /**
     * Runs `work` under a session advisory lock of the owner's streams, on a connection of its own, or answers undefined
     * at once when another server holds it: one collection at a time across the servers of a database
     */
    async exclusive<T>(owner: string, work: () => Promise<T>): Promise<T | undefined> {
        checked(owner);
        const key = `statenet-streams:${this.workspaceId}:${owner}`;
        const client = await this.db.pool.connect();
        let broken = false;
        try {
            const taken = await client.query<{ taken: boolean }>(`SELECT pg_try_advisory_lock(${schemaLock('$1')}) AS taken`, [key]);
            if (taken.rows[0]?.taken !== true) return undefined;
            try {
                return await work();
            } finally {
                await client.query(`SELECT pg_advisory_unlock(${schemaLock('$1')})`, [key]).catch(() => {
                    broken = true;
                });
            }
        } finally {
            // a connection whose unlock failed is closed, so the lock never outlives the work
            client.release(broken);
        }
    }
}
