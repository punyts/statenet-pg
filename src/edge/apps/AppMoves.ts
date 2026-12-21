import { appPattern, type AppMoveInput, type AppMoveRecord, type AppMoveStore } from '@punyts/statenet/edge';
import type { Database } from '../../index.js';
import { Permissions } from '../permissions/Permissions.js';

/**
 * Moves of apps from a person's workspace into an org's (`app_move`). The move's transaction copies the bytes the app
 * refers to into the org's byte store (the own workspace's store keeps its own until its collection lets them go), moves the
 * app's rows in each app table by `workspace_id` and `app_id` (`chat_entry`, and the ones given), its links and the
 * entries of the people who opened them, makes the mover its creator in the org, and writes the audit log
 */
export class AppMoves implements AppMoveStore {
    private readonly appTables: readonly string[];

    constructor(
        private readonly db: Database,
        /** The tables of other packages whose rows move with an app, each with `workspace_id` and `app_id` */
        options: { readonly appTables?: readonly string[] } = {}
    ) {
        this.appTables = [...(options.appTables ?? []), 'chat_entry'];
    }

    async pending(userId: string, appId: string): Promise<AppMoveRecord | undefined> {
        const row = (await this.db.query<{ copied: unknown; moved: boolean; org_id: string }>('SELECT copied, moved, org_id::text FROM app_move WHERE user_id = $1 AND app_id = $2', [userId, appId])).rows[0];
        return row === undefined ? undefined : { orgId: row.org_id, moved: row.moved, ...(row.copied !== null && { copied: row.copied }) };
    }

    async start(userId: string, appId: string, orgId: string): Promise<void> {
        await this.db.query('INSERT INTO app_move (user_id, app_id, org_id, started_at) VALUES ($1, $2, $3, now()) ON CONFLICT (user_id, app_id) DO NOTHING', [userId, appId, orgId]);
    }

    async copied(userId: string, appId: string, copied: unknown): Promise<void> {
        await this.db.query('UPDATE app_move SET copied = $3 WHERE user_id = $1 AND app_id = $2', [userId, appId, JSON.stringify(copied)]);
    }

    async move(input: AppMoveInput): Promise<void> {
        const { from, into, appId } = input;
        await this.db.transaction(
            async (tx) => {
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
                if (hashes.length > 0) {
                    const copy = [from, into, input.fromNumber, input.intoNumber, hashes];
                    await tx.query('INSERT INTO stream (workspace_id, owner, hash, size, stored_at) SELECT $2, $4, hash, size, stored_at FROM stream WHERE workspace_id = $1 AND owner = $3 AND hash = ANY($5::text[]) ON CONFLICT DO NOTHING', copy);
                    await tx.query('INSERT INTO stream_chunk (workspace_id, owner, hash, n, bytes) SELECT $2, $4, hash, n, bytes FROM stream_chunk WHERE workspace_id = $1 AND owner = $3 AND hash = ANY($5::text[]) ON CONFLICT DO NOTHING', copy);
                }
                for (const table of this.appTables) await tx.query(`UPDATE ${table} SET workspace_id = $2 WHERE workspace_id = $1 AND app_id = $3`, [from, into, appId]);
                // The app's links, and the entries of the people who opened them, move to the org's tree
                await tx.query("UPDATE permission SET owner = $2::numeric WHERE owner = $1::numeric AND pattern = $3 AND kind IN ('link.view', 'link.use', 'link.remix', 'opened')", [input.fromNumber, input.intoNumber, appPattern(appId)]);
                const table = new Permissions(this.db, undefined, tx);
                await table.ensureCreator(input.intoNumber, appPattern(appId), input.userId);
                await table.audit({ orgId: input.orgId, workspaceId: into, actorId: input.userId, action: 'app.moved_in', targetKind: 'app', targetId: appId, detail: input.detail });
                await tx.query('UPDATE app_move SET moved = true WHERE user_id = $1 AND app_id = $2', [input.userId, appId]);
            },
            { workspaceIds: [from, into] }
        );
    }

    async forget(userId: string, appId: string): Promise<void> {
        await this.db.query('DELETE FROM app_move WHERE user_id = $1 AND app_id = $2', [userId, appId]);
    }
}
