import type { AppMoveRows, RetentionRows, WorkspaceRows } from '@punyts/statenet/edge';
import type { Database } from '../index.js';
import { PgStateStore } from '../state/PgStateStore.js';

const STATE = new PgStateStore();

/** The tables of a workspace that stay in Postgres, each by `workspace_id`, deleted with an org */
const WORKSPACE_TABLES = ['stream_chunk', 'stream', 'chat_entry'] as const;

/** A query of a workspace's rows that an export includes under its key, given the workspace id as `$1` */
export interface WorkspaceExport {
    readonly key: string;
    readonly sql: string;
}

/**
 * An org workspace's rows that stay in Postgres (docs/design/edge-state.md): its streams, chats, people's state and the
 * tables of other packages, given (`workspaceTables`, deleted first in the order given; `workspaceExports`, first in
 * the export)
 */
export function pgWorkspaceRows(db: Database, options: { readonly workspaceTables?: readonly string[]; readonly workspaceExports?: readonly WorkspaceExport[] } = {}): WorkspaceRows {
    const tables = [...(options.workspaceTables ?? []), ...WORKSPACE_TABLES];
    const exports = options.workspaceExports ?? [];
    return {
        export: (workspaceId) =>
            db.transaction(
                async (tx) => {
                    const rows = async (sql: string): Promise<unknown[]> => (await tx.query(sql, [workspaceId])).rows;
                    const data: Record<string, unknown> = {};
                    for (const { key, sql } of exports) data[key] = await rows(sql);
                    // Each person's state of each app, by statenet address, read back in key order
                    data['states'] = await Promise.all(
                        (await tx.query<{ address: string; revision: string | number; updated_at: Date }>('SELECT address, revision, updated_at FROM namespace_head WHERE workspace_id = $1 ORDER BY address', [workspaceId])).rows.map(async (head) => {
                            const read = await STATE.read(tx, head.address);
                            return { address: head.address, revision: Number(head.revision), updatedAt: head.updated_at, state: read.value ?? {}, meta: Object.fromEntries(read.meta) };
                        })
                    );
                    data['streams'] = await rows('SELECT owner, hash, size, stored_at FROM stream WHERE workspace_id = $1 ORDER BY owner, stored_at, hash');
                    return data;
                },
                { workspaceIds: [workspaceId] }
            ),
        remove: (workspaceId) =>
            db.transaction(
                async (tx) => {
                    for (const table of tables) await tx.query(`DELETE FROM ${table} WHERE workspace_id = $1`, [workspaceId]);
                },
                { workspaceIds: [workspaceId] }
            )
    };
}

/** An org's retention sweep of its workspace's chats, and the instances of people no longer in it */
export function pgRetentionRows(db: Database): RetentionRows {
    return {
        sweep: (workspaceId, before, memberIds) =>
            db.transaction(
                async (tx) => {
                    const chats = (await tx.query('DELETE FROM chat_entry WHERE workspace_id = $1 AND at < $2', [workspaceId, before])).rowCount ?? 0;
                    // The state of people no longer in the org (and the workspace's own preview state) not changed since then
                    const addresses = (
                        await tx.query<{ address: string }>(
                            `SELECT address FROM namespace_head WHERE workspace_id = $1 AND updated_at < $2 AND split_part(address, '/', 2) = 'instance'
                                AND split_part(address, '/', 1) NOT IN (SELECT number::text FROM statenet_owner WHERE id::text = ANY($3::text[]))`,
                            [workspaceId, before, memberIds]
                        )
                    ).rows.map((row) => row.address);
                    return { chats, addresses };
                },
                { workspaceIds: [workspaceId] }
            )
    };
}

/**
 * An app's rows on its move from a person's workspace into an org's: the streams its parts and instances hold, copied,
 * and its rows in the app tables (`chat_entry`, and the ones given), moved. Both may run again
 */
export function pgAppMoveRows(db: Database, options: { readonly appTables?: readonly string[] } = {}): AppMoveRows {
    const appTables = [...(options.appTables ?? []), 'chat_entry'];
    return {
        copyStreams: (input) =>
            db.transaction(
                async (tx) => {
                    const { from, into, appId } = input;
                    const instanceHashes = await tx.query<{ hash: string }>(
                        // the state, and the log and history its changes keep, which undo and catch-up send again
                        `SELECT DISTINCT m[1] AS hash FROM (
                             SELECT address, value FROM state_node WHERE workspace_id = $1
                             UNION ALL SELECT address, value FROM state_change WHERE workspace_id = $1
                         ) AS held, regexp_matches(value::text, '@bytes.{1,4}([0-9a-f]{64})', 'g') AS m
                         WHERE split_part(address, '/', 2) = 'instance' AND split_part(address, '/', 3) IN ($2, $2 || '.test')`,
                        [from, appId]
                    );
                    const hashes = [...new Set([...input.partHashes, ...instanceHashes.rows.map((row) => row.hash)])];
                    if (hashes.length === 0) return;
                    const copy = [from, into, input.fromNumber, input.intoNumber, hashes];
                    await tx.query('INSERT INTO stream (workspace_id, owner, hash, size, stored_at) SELECT $2, $4, hash, size, stored_at FROM stream WHERE workspace_id = $1 AND owner = $3 AND hash = ANY($5::text[]) ON CONFLICT DO NOTHING', copy);
                    await tx.query('INSERT INTO stream_chunk (workspace_id, owner, hash, n, bytes) SELECT $2, $4, hash, n, bytes FROM stream_chunk WHERE workspace_id = $1 AND owner = $3 AND hash = ANY($5::text[]) ON CONFLICT DO NOTHING', copy);
                },
                { workspaceIds: [input.from, input.into] }
            ),
        moveAppRows: (input) =>
            db.transaction(
                async (tx) => {
                    for (const table of appTables) await tx.query(`UPDATE ${table} SET workspace_id = $2 WHERE workspace_id = $1 AND app_id = $3`, [input.from, input.into, input.appId]);
                },
                { workspaceIds: [input.from, input.into] }
            )
    };
}
