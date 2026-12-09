import { createHash } from 'node:crypto';
import { readAll } from '@punyts/state-sync/authority';
import type { ByteStore } from '@punyts/state-sync/authority';

const streamUsage = async (store: ByteStore, owner: string): Promise<number> => (await store.list(owner)).reduce((sum, stored) => sum + stored.size, 0);
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '../migrations.js';
import { createTestDatabase } from '../testing/testDatabase.js';
import type { TestDatabase } from '../testing/testDatabase.js';
import { PgByteStore, STREAM_CHUNK_BYTES } from './PgByteStore.js';

const WORKSPACE = 'c0000000-0000-4000-8000-0000000000cc';
const OTHER = 'c0000000-0000-4000-8000-0000000000dd';
let test: TestDatabase;

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

async function* chunked(data: Uint8Array, size: number): AsyncIterable<Uint8Array> {
    for (let offset = 0; offset < data.length; offset += size) yield data.subarray(offset, offset + size);
}

/** Bytes that differ along their length, so a range read in the wrong place shows */
const pattern = (size: number): Uint8Array => Uint8Array.from({ length: size }, (_, index) => (index * 7 + (index >> 10)) % 251);

describe('the Postgres stream store', () => {
    it('should put a stream across several 1 MiB rows and read it back whole', async () => {
        // Arrange
        const store = new PgByteStore(test.db, WORKSPACE);
        const data = pattern(2 * STREAM_CHUNK_BYTES + 123);

        // Act
        const put = await store.put('1000000001', chunked(data, 300_000), 10 * STREAM_CHUNK_BYTES);

        // Assert
        expect(put).toMatchObject({ kind: 'stored', hash: sha(data), size: data.length, created: true });
        expect(put.kind === 'stored' && put.head.length).toBe(4096);
        expect(sha(await readAll((await store.open('1000000001', sha(data)))!))).toBe(sha(data));
        const rows = await test.db.transaction((tx) => tx.query<{ count: number }>('SELECT count(*)::int AS count FROM stream_chunk'), { workspaceIds: [WORKSPACE] });
        expect(rows.rows[0]?.count).toBe(3);
    });

    it('should read a range that spans two rows, both ends included', async () => {
        // Arrange
        const store = new PgByteStore(test.db, WORKSPACE);
        const data = pattern(STREAM_CHUNK_BYTES + 50);
        const put = await store.put('1000000002', data, 10 * STREAM_CHUNK_BYTES);
        const hash = put.kind === 'stored' ? put.hash : '';
        const start = STREAM_CHUNK_BYTES - 10;
        const end = STREAM_CHUNK_BYTES + 9;

        // Act
        const range = await readAll((await store.open('1000000002', hash, { start, end }))!);

        // Assert
        expect(Array.from(range)).toEqual(Array.from(data.subarray(start, end + 1)));
    });

    it('should keep the same bytes once and keep nothing of one over the limit', async () => {
        // Arrange
        const store = new PgByteStore(test.db, WORKSPACE);
        await store.put('1000000003', new TextEncoder().encode('same'), 100);

        // Act
        const again = await store.put('1000000003', new TextEncoder().encode('same'), 100);
        const large = await store.put('1000000003', chunked(pattern(500), 100), 200);

        // Assert
        expect(again).toMatchObject({ kind: 'stored', created: false });
        expect(large).toEqual({ kind: 'too-large' });
        expect(await store.list('1000000003')).toHaveLength(1);
        expect(await streamUsage(store, '1000000003')).toBe(4);
        const pending = await test.db.transaction((tx) => tx.query<{ count: number }>("SELECT count(*)::int AS count FROM stream_chunk WHERE hash LIKE 'pending-%'"), { workspaceIds: [WORKSPACE] });
        expect(pending.rows[0]?.count).toBe(0);
    });

    it('should remove a stream, and show nothing of one workspace to another', async () => {
        // Arrange
        const store = new PgByteStore(test.db, WORKSPACE);
        const other = new PgByteStore(test.db, OTHER);
        const put = await store.put('1000000004', new TextEncoder().encode('mine'), 100);
        const hash = put.kind === 'stored' ? put.hash : '';

        // Act
        const seen = await other.open('1000000004', hash);
        const removed = await store.remove('1000000004', hash);

        // Assert
        expect(seen).toBeUndefined();
        expect(removed).toBe(true);
        expect(await store.stat('1000000004', hash)).toBeUndefined();
    });

    it('should hold no transaction open while the bytes arrive, and leave no rows of a put whose source fails', async () => {
        // Arrange
        const store = new PgByteStore(test.db, WORKSPACE);
        let open = -1;
        async function* failing(): AsyncIterable<Uint8Array> {
            yield pattern(STREAM_CHUNK_BYTES + 10);
            const active = await test.db.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE '%stream_chunk%'");
            open = active.rows[0]?.count ?? -1;
            throw new Error('the client went away');
        }

        // Act
        const put = store.put('1000000005', failing(), 10 * STREAM_CHUNK_BYTES);

        // Assert
        await expect(put).rejects.toThrow('the client went away');
        expect(open).toBe(0);
        const rows = await test.db.transaction((tx) => tx.query<{ count: number }>("SELECT count(*)::int AS count FROM stream_chunk WHERE owner = '1000000005'"), { workspaceIds: [WORKSPACE] });
        expect(rows.rows[0]?.count).toBe(0);
    });

    it('should answer two puts of the same bytes at once as stored once, and keep bytes stored again from an earlier removal', async () => {
        // Arrange
        const store = new PgByteStore(test.db, WORKSPACE);
        const data = new TextEncoder().encode('twice');

        // Act
        const puts = await Promise.all([store.put('1000000006', data, 100), store.put('1000000006', data, 100)]);
        const first = puts[0];
        await new Promise((resolve) => setTimeout(resolve, 5));
        const later = await store.put('1000000006', data, 100);
        const earlier = await store.remove('1000000006', sha(data), first.kind === 'stored' ? first.storedAt : 0);

        // Assert
        expect(puts.filter((put) => put.kind === 'stored' && put.created)).toHaveLength(1);
        expect(earlier).toBe(false);
        expect((await store.stat('1000000006', sha(data)))?.storedAt).toBe(later.kind === 'stored' ? later.storedAt : -1);
        expect(await store.remove('1000000006', sha(data), later.kind === 'stored' ? later.storedAt : 0)).toBe(true);
    });

    it('should clean up the rows of a put cut short, and run one exclusive work for an owner at a time', async () => {
        // Arrange
        const store = new PgByteStore(test.db, WORKSPACE);
        const old = Date.now() - 2 * 60 * 60 * 1000;
        await test.db.transaction((tx) => tx.query('INSERT INTO stream_chunk (workspace_id, owner, hash, n, bytes) VALUES ($1, $2, $3, 0, $4)', [WORKSPACE, '1000000007', `pending-${old}-x`, Buffer.from('cut')]), { workspaceIds: [WORKSPACE] });
        await test.db.transaction((tx) => tx.query('INSERT INTO stream_chunk (workspace_id, owner, hash, n, bytes) VALUES ($1, $2, $3, 0, $4)', [WORKSPACE, '1000000007', `pending-${Date.now()}-y`, Buffer.from('busy')]), { workspaceIds: [WORKSPACE] });
        let inner: string | undefined = 'not run';

        // Act
        const removed = await store.cleanUp('1000000007', Date.now() - 60 * 60 * 1000);
        const outer = await store.exclusive('1000000007', async () => {
            inner = await store.exclusive('1000000007', async () => 'ran');
            return 'held';
        });

        // Assert
        expect(removed).toBe(1);
        expect(outer).toBe('held');
        expect(inner).toBeUndefined();
        expect(await store.exclusive('1000000007', async () => 'again')).toBe('again');
    });
});
