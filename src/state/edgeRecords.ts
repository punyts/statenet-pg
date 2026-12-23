import { EDGE_LOOKUPS, isEdgeAddress, lookupKey, lookupRowsOf } from '@punyts/statenet/edge';
import type { EdgeRecordStorage, LookupRow, OwnerKind, StoredLookupHit } from '@punyts/statenet/edge';
import type { Database, Queryable } from '../db/Database.js';
import { PgStateStore } from './PgStateStore.js';
import type { JsonObject } from './PgStateStore.js';

/** How long a claim of a unique lookup key holds when its server never gives it up: far longer than any save */
const CLAIM_SECONDS = 60;

/** A claim another address holds one of the keys of */
class ClaimRefused extends Error {
    constructor(readonly lookup: string) {
        super(`The ${lookup} is claimed`);
    }
}

const UNIQUE = new Set(EDGE_LOOKUPS.filter((declaration) => declaration.unique === true).map((declaration) => declaration.name));

/**
 * Replaces the lookup rows of an owner's edge namespace (`<owner>/edge`) with those of the state being saved, in the
 * save's transaction (docs/design/edge-state.md). A unique key an expired row of another owner held is given up first.
 * Nothing for any other address
 */
export async function writeLookups(tx: Queryable, address: string, state: JsonObject): Promise<void> {
    if (!isEdgeAddress(address)) return;
    const rows = lookupRowsOf(state as never);
    await tx.query('DELETE FROM state_lookup WHERE address = $1', [address]);
    if (rows.length === 0) return;
    for (const row of rows) {
        if (UNIQUE.has(row.name)) await tx.query('DELETE FROM state_lookup WHERE is_unique AND name = $1 AND key = $2 AND address <> $3 AND expires_at <= now()', [row.name, row.key, address]);
    }
    // A unique key another owner's save holds stays theirs: this save keeps its state without that row rather than
    // failing, since a failed save holds every later change. Changes claim their unique keys (`lookup_claim`) and
    // check them before they are written, so only a write outside the edge's records meets one
    await tx.query(
        `INSERT INTO state_lookup (address, name, key, path, value, expires_at, is_unique)
         SELECT $1, name, key, path, value::json, expires_at, is_unique
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::boolean[]) AS row (name, key, path, value, expires_at, is_unique)
         ON CONFLICT DO NOTHING`,
        [
            address,
            rows.map((row) => row.name),
            rows.map((row) => row.key),
            rows.map((row) => row.path),
            rows.map((row) => (row.value === undefined ? null : JSON.stringify(row.value))),
            rows.map((row) => row.expiresAt ?? null),
            rows.map((row) => UNIQUE.has(row.name))
        ]
    );
}

/**
 * What the edge's records need of Postgres: an edge namespace's stored state, read in its workspace; the lookup rows
 * the aggregate keeps; and the registry of owners (`statenet_owner`)
 */
export class PgEdgeRecordStorage implements EdgeRecordStorage {
    private readonly store = new PgStateStore();

    constructor(private readonly db: Database) {}

    async read(address: string, workspaceId: string): Promise<JsonObject | undefined> {
        return this.db.transaction(async (tx) => (await this.store.read(tx, address)).value, { workspaceIds: [workspaceId] });
    }

    async find(lookup: string, key: string, now: Date): Promise<StoredLookupHit[]> {
        const rows = (
            await this.db.query<{ address: string; owner: string; path: string; value: JsonObject | null }>(
                `SELECT l.address, o.id::text AS owner, l.path, l.value FROM state_lookup l JOIN statenet_owner o ON o.number::text = split_part(l.address, '/', 1)
                  WHERE l.name = $1 AND l.key = $2 AND (l.expires_at IS NULL OR l.expires_at > $3)`,
                [lookup, lookupKey(lookup, key), now.toISOString()]
            )
        ).rows;
        return rows.map((row) => ({ address: row.address, owner: row.owner, path: row.path, value: row.value ?? {} }));
    }

    async claim(address: string, rows: readonly LookupRow[]): Promise<string | undefined> {
        const keys = [...new Map(rows.map((row) => [`${row.name}\n${row.key}`, { name: row.name, key: row.key }])).values()];
        if (keys.length === 0) return undefined;
        const taken = await this.db.transaction(async (tx) => {
            // one statement in one order: a claim of the same key at once waits for this one, then finds it held. A
            // key another address claimed is taken over only once that claim has lapsed
            const claimed = (
                await tx.query<{ name: string; key: string }>(
                    `INSERT INTO lookup_claim (name, key, address, until)
                     SELECT name, key, $1, now() + make_interval(secs => $4) FROM unnest($2::text[], $3::text[]) AS claim (name, key) ORDER BY name, key
                     ON CONFLICT (name, key) DO UPDATE SET address = EXCLUDED.address, until = EXCLUDED.until
                     WHERE lookup_claim.address = EXCLUDED.address OR lookup_claim.until <= now()
                     RETURNING name, key`,
                    [address, keys.map((key) => key.name), keys.map((key) => key.key), CLAIM_SECONDS]
                )
            ).rows;
            const got = new Set(claimed.map((row) => `${row.name}\n${row.key}`));
            const missing = keys.find((key) => !got.has(`${key.name}\n${key.key}`));
            // all or nothing: rolled back, so no key of a refused claim stays claimed
            if (missing !== undefined) throw new ClaimRefused(missing.name);
            return undefined;
        }).catch((error: unknown) => {
            if (error instanceof ClaimRefused) return error.lookup;
            throw error;
        });
        return taken;
    }

    async release(address: string, rows: readonly LookupRow[]): Promise<void> {
        if (rows.length === 0) return;
        await this.db.query('DELETE FROM lookup_claim c USING unnest($2::text[], $3::text[]) AS claim (name, key) WHERE c.address = $1 AND c.name = claim.name AND c.key = claim.key', [
            address,
            rows.map((row) => row.name),
            rows.map((row) => row.key)
        ]);
    }

    async register(kind: OwnerKind, id: string, workspaceId: string): Promise<string> {
        await this.db.query("INSERT INTO statenet_owner (number, kind, id, workspace_id) VALUES (nextval('statenet_owner_number'), $1, $2, $3) ON CONFLICT (id) DO NOTHING", [kind, id, workspaceId]);
        const row = (await this.db.query<{ number: string }>('SELECT number::text AS number FROM statenet_owner WHERE id = $1', [id])).rows[0];
        if (row === undefined) throw new Error(`The owner ${id} was not registered`);
        return row.number;
    }

    async owners(kind: OwnerKind): Promise<string[]> {
        return (await this.db.query<{ id: string }>('SELECT id::text AS id FROM statenet_owner WHERE kind = $1 ORDER BY number', [kind])).rows.map((row) => row.id);
    }
}
