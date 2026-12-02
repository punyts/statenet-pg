import type { OrgExport, OrgLifecycleStore } from '@punyts/statenet/edge';
import type { Database } from '../../index.js';
import { PgStateStore } from '../../state/PgStateStore.js';
import { Permissions } from '../permissions/Permissions.js';
import { audit } from './Orgs.js';

const STATE = new PgStateStore();

/** The edge's tables that hold a workspace's rows, each by `workspace_id`, deleted with an org */
const EDGE_WORKSPACE_TABLES = ['stream_chunk', 'stream', 'chat_entry', 'workspace_stamp'] as const;

/** A query of a workspace's rows that an export includes under its key, given the workspace id as `$1` */
export interface WorkspaceExport {
    readonly key: string;
    readonly sql: string;
}

/**
 * An org's whole life past its people: its export (policies, domains, the entries under it, its workspace's rows and
 * people's state, the audit log) and its deletion. Other packages' workspace tables are given: their rows are deleted
 * with the org (first, in the order given) and their exports come first in the workspace's
 */
export class OrgLifecycle implements OrgLifecycleStore {
    private readonly workspaceTables: readonly string[];
    private readonly workspaceExports: readonly WorkspaceExport[];

    constructor(
        private readonly db: Database,
        options: { readonly workspaceTables?: readonly string[]; readonly workspaceExports?: readonly WorkspaceExport[] } = {}
    ) {
        this.workspaceTables = [...(options.workspaceTables ?? []), ...EDGE_WORKSPACE_TABLES];
        this.workspaceExports = options.workspaceExports ?? [];
    }

    async exportData(orgId: string, workspaceId: string): Promise<OrgExport> {
        const workspace = await this.db.transaction(
            async (tx) => {
                const rows = async (sql: string): Promise<unknown[]> => (await tx.query(sql, [workspaceId])).rows;
                const data: Record<string, unknown> = {};
                for (const { key, sql } of this.workspaceExports) data[key] = await rows(sql);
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
        );
        const rows = async (sql: string): Promise<unknown[]> => (await this.db.query(sql, [orgId])).rows;
        return {
            policy: (await rows('SELECT policy FROM org_policy WHERE org_id = $1'))[0] ?? { policy: {} },
            domains: await rows('SELECT domain, verified_at FROM org_domain WHERE org_id = $1 ORDER BY domain'),
            permissions: await rows(
                'SELECT p.id, p.pattern, p.subject, p.rights, p.parent, p.kind, p.made_by, p.created_at, p.until, p.revoked_at, p.revoked_by FROM permission p JOIN org o ON o.owner_number = p.owner WHERE o.id = $1 ORDER BY p.created_at, p.id'
            ),
            workspace,
            audit: await rows('SELECT id, actor_id, action, target_kind, target_id, detail, ip, at FROM audit_event WHERE org_id = $1 ORDER BY id')
        };
    }

    /** The deletion's audit detail is `detail` with the number of members the org had (`members`) */
    remove(orgId: string, workspaceId: string, actorId: string, detail: Record<string, unknown>): Promise<string[]> {
        return this.db.transaction(
            async (tx) => {
                const members = (await tx.query<{ user_id: string }>('SELECT user_id FROM org_member WHERE org_id = $1', [orgId])).rows.map((row) => row.user_id);
                for (const table of this.workspaceTables) await tx.query(`DELETE FROM ${table} WHERE workspace_id = $1`, [workspaceId]);
                // Entries are never deleted: what was given under the org, its links included, is revoked
                await new Permissions(this.db, undefined, tx).revokeWhere('p.owner = (SELECT owner_number FROM org WHERE id = $1)', [orgId], actorId);
                // The workspace, members, groups, invites, domains, provider, policies and the org's identities go with the org
                await tx.query('DELETE FROM org WHERE id = $1', [orgId]);
                await audit(tx, { orgId, workspaceId, actorId, action: 'org.deleted', targetKind: 'org', targetId: orgId, detail: { ...detail, members: members.length } });
                return members;
            },
            { workspaceIds: [workspaceId] }
        );
    }
}
