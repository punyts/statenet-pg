import type { PendingRequestRow, PendingRequestStore, StateHead, StateHeadStore } from '@punyts/statenet/edge';
import type { Database } from '../../index.js';
import { PgStateStore } from '../../state/PgStateStore.js';

const STATE = new PgStateStore();

/** The heads of each workspace's namespaces (`namespace_head`), read in transactions scoped to the workspace */
export class StateHeads implements StateHeadStore {
    constructor(private readonly db: Database) {}

    addresses(workspaceId: string): Promise<string[]> {
        return this.db.transaction(async (tx) => (await tx.query<{ address: string }>('SELECT address FROM namespace_head WHERE workspace_id = $1', [workspaceId])).rows.map((row) => row.address), { workspaceIds: [workspaceId] });
    }

    appAddresses(workspaceId: string, appId: string): Promise<string[]> {
        return this.db.transaction(
            async (tx) =>
                (await tx.query<{ address: string }>("SELECT address FROM namespace_head WHERE workspace_id = $1 AND split_part(address, '/', 3) = $2 AND split_part(address, '/', 2) = 'instance'", [workspaceId, appId])).rows.map(
                    (row) => row.address
                ),
            { workspaceIds: [workspaceId] }
        );
    }

    async heads(workspaceId: string, prefixes: readonly string[]): Promise<StateHead[]> {
        if (prefixes.length === 0) return [];
        const rows = await this.db.transaction(
            async (tx) =>
                (
                    await tx.query<{ address: string; revision: string; updated_at: Date; node: string | null; epoch: string | null }>(
                        `SELECT h.address, h.revision, h.updated_at, o.node, o.epoch FROM namespace_head h LEFT JOIN namespace_owner o ON o.address = h.address AND o.lease_until > now()
                         WHERE h.workspace_id = $1 AND h.address LIKE ANY($2::text[]) AND h.address NOT LIKE '%.test' ORDER BY h.address`,
                        [workspaceId, prefixes.map((prefix) => `${prefix}%`)]
                    )
                ).rows,
            { workspaceIds: [workspaceId] }
        );
        return rows.map((row) => ({
            address: row.address,
            revision: Number(row.revision),
            updatedAt: row.updated_at,
            ...(row.node !== null && row.epoch !== null && { authority: { node: row.node, epoch: Number(row.epoch) } })
        }));
    }

    async recent(workspaceId: string, prefix: string): Promise<StateHead[]> {
        const rows = await this.db.transaction(
            async (tx) =>
                (
                    await tx.query<{ address: string; revision: string; updated_at: Date }>(
                        "SELECT address, revision, updated_at FROM namespace_head WHERE workspace_id = $1 AND address LIKE $2 AND address NOT LIKE '%.test' ORDER BY updated_at DESC, address",
                        [workspaceId, `${prefix}%`]
                    )
                ).rows,
            { workspaceIds: [workspaceId] }
        );
        return rows.map((row) => ({ address: row.address, revision: Number(row.revision), updatedAt: row.updated_at }));
    }

    async users(workspaceId: string, appId: string, orgId: string): Promise<Array<{ userId: string; name: string; updatedAt: Date }>> {
        const rows = await this.db.transaction(
            async (tx) =>
                (
                    await tx.query<{ person: string; updated_at: Date; name: string | null }>(
                        `SELECT u.id::text AS person, h.updated_at, u.name
                           FROM namespace_head h
                           JOIN app_user u ON u.owner_number::text = split_part(h.address, '/', 1)
                           JOIN org_member m ON m.org_id = $3 AND m.user_id = u.id
                          WHERE h.workspace_id = $1 AND h.address = split_part(h.address, '/', 1) || '/instance/' || $2
                          ORDER BY h.updated_at DESC, person`,
                        [workspaceId, appId, orgId]
                    )
                ).rows,
            { workspaceIds: [workspaceId] }
        );
        return rows.map((row) => ({ userId: row.person, name: row.name ?? '', updatedAt: row.updated_at }));
    }

    read(workspaceId: string, address: string): Promise<{ updatedAt: Date; value: Record<string, unknown> } | undefined> {
        return this.db.transaction(
            async (tx) => {
                const head = (await tx.query<{ updated_at: Date }>('SELECT updated_at FROM namespace_head WHERE address = $1 AND workspace_id = $2', [address, workspaceId])).rows[0];
                const state = await STATE.read(tx, address);
                return head === undefined || state.value === undefined ? undefined : { updatedAt: head.updated_at, value: state.value };
            },
            { workspaceIds: [workspaceId] }
        );
    }

    async releaseLeases(nodeId: string): Promise<void> {
        await this.db.query('UPDATE namespace_owner SET lease_until = now() WHERE node = $1', [nodeId]);
    }
}

/**
 * The requests waiting on the datasets of workspaces (`pending_request`), which each dataset's namespace keeps as it
 * saves (docs/design/statenet-requests.md, R3c). Read in transactions scoped to the workspaces
 */
export class PgPendingRequests implements PendingRequestStore {
    constructor(private readonly db: Database) {}

    async of(workspaceIds: readonly string[], now: Date, limit: number): Promise<PendingRequestRow[]> {
        if (workspaceIds.length === 0) return [];
        const rows = await this.db.transaction(
            async (tx) =>
                (
                    await tx.query<{ address: string; id: string; workspace_id: string; subject: string; at: Date; until: Date }>(
                        'SELECT address, id, workspace_id::text, subject, at, until FROM pending_request WHERE workspace_id = ANY($1::uuid[]) AND until > $2 ORDER BY at, id LIMIT $3',
                        [workspaceIds, now, limit]
                    )
                ).rows,
            { workspaceIds }
        );
        return rows.map((row) => ({ address: row.address, id: row.id, workspaceId: row.workspace_id, subject: row.subject, at: row.at, until: row.until }));
    }

    async count(workspaceIds: readonly string[], now: Date): Promise<number> {
        if (workspaceIds.length === 0) return 0;
        return this.db.transaction(
            async (tx) => Number((await tx.query<{ n: string }>('SELECT count(*)::text AS n FROM pending_request WHERE workspace_id = ANY($1::uuid[]) AND until > $2', [workspaceIds, now])).rows[0]?.n ?? 0),
            { workspaceIds }
        );
    }
}
