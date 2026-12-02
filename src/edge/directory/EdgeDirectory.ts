import type { EdgeDirectory, NumberedOwner, OrgRole, Principal } from '@punyts/statenet/edge';
import type { Database } from '../../index.js';

/** Who is who across the edge's tables (`org`, `workspace`, `org_member`, `org_group`, `app_user`), read together */
export class PgEdgeDirectory implements EdgeDirectory {
    constructor(private readonly db: Database) {}

    async orgOfWorkspace(workspaceId: string, userId?: string): Promise<{ orgId: string; number: string; role?: OrgRole } | undefined> {
        const row = (
            await this.db.query<{ org_id: string; number: string; role: OrgRole | null }>(
                `SELECT o.id::text AS org_id, o.owner_number::text AS number, m.role FROM workspace w JOIN org o ON o.id = w.org_id
                 LEFT JOIN org_member m ON m.org_id = w.org_id AND m.user_id::text = $2 WHERE w.id::text = $1 AND w.kind = 'org'`,
                [workspaceId, userId ?? '']
            )
        ).rows[0];
        return row === undefined ? undefined : { orgId: row.org_id, number: row.number, ...(row.role !== null && { role: row.role }) };
    }

    async orgWorkspacesOf(userId: string): Promise<Array<{ workspaceId: string; orgId: string; role: OrgRole }>> {
        return (
            await this.db.query<{ id: string; org_id: string; role: OrgRole }>(
                "SELECT w.id::text, w.org_id::text, m.role FROM workspace w JOIN org_member m ON m.org_id = w.org_id AND m.user_id::text = $1 WHERE w.kind = 'org' ORDER BY w.created_at",
                [userId]
            )
        ).rows.map((row) => ({ workspaceId: row.id, orgId: row.org_id, role: row.role }));
    }

    async peopleByNumber(numbers: readonly string[]): Promise<NumberedOwner[]> {
        return (await this.db.query<NumberedOwner>('SELECT owner_number::text AS number, id::text, name FROM app_user WHERE owner_number::text = ANY($1::text[])', [numbers])).rows;
    }

    async orgsByNumber(numbers: readonly string[]): Promise<NumberedOwner[]> {
        return (await this.db.query<NumberedOwner>('SELECT owner_number::text AS number, id::text, name FROM org WHERE owner_number::text = ANY($1::text[])', [numbers])).rows;
    }

    async groupNames(ids: readonly string[]): Promise<Map<string, string>> {
        return new Map((await this.db.query<{ id: string; name: string }>('SELECT id::text, name FROM org_group WHERE id::text = ANY($1::text[])', [ids])).rows.map((row) => [row.id, row.name] as const));
    }

    async memberNumber(orgId: string, userId: string): Promise<string | undefined> {
        return (await this.db.query<{ number: string }>('SELECT u.owner_number::text AS number FROM org_member m JOIN app_user u ON u.id = m.user_id WHERE m.org_id::text = $1 AND m.user_id::text = $2', [orgId, userId])).rows[0]?.number;
    }

    async memberName(orgId: string, userId: string): Promise<string | undefined> {
        return (await this.db.query<{ name: string }>('SELECT u.name FROM org_member m JOIN app_user u ON u.id = m.user_id WHERE m.org_id::text = $1 AND m.user_id::text = $2', [orgId, userId])).rows[0]?.name;
    }

    async isMember(orgId: string, userId: string): Promise<boolean> {
        return (await this.db.query('SELECT 1 FROM org_member WHERE org_id::text = $1 AND user_id::text = $2', [orgId, userId])).rows.length > 0;
    }

    async hasGroup(orgId: string, groupId: string): Promise<boolean> {
        return (await this.db.query('SELECT 1 FROM org_group WHERE org_id::text = $1 AND id::text = $2', [orgId, groupId])).rows.length > 0;
    }

    async administers(userId: string, orgNumbers: readonly string[]): Promise<boolean> {
        return (
            (await this.db.query("SELECT 1 FROM org_member m JOIN org o ON o.id = m.org_id WHERE m.user_id::text = $1 AND m.role IN ('owner', 'admin') AND o.owner_number::text = ANY($2::text[])", [userId, orgNumbers])).rows
                .length > 0
        );
    }

    async principals(ids: readonly string[]): Promise<Map<string, Principal>> {
        const found = new Map<string, Principal>();
        const unique = [...new Set(ids)];
        if (unique.length === 0) return found;
        for (const row of (await this.db.query<{ id: string; name: string }>('SELECT w.id::text AS id, o.name FROM workspace w JOIN org o ON o.id = w.org_id WHERE w.id::text = ANY($1::text[])', [unique])).rows) {
            found.set(row.id, { id: row.id, name: row.name, org: true });
        }
        for (const row of (await this.db.query<{ id: string; name: string; email: string | null }>('SELECT id::text AS id, name, email FROM app_user WHERE id::text = ANY($1::text[])', [unique])).rows) {
            if (!found.has(row.id)) found.set(row.id, { id: row.id, name: row.name, ...(row.email !== null && { email: row.email }) });
        }
        return found;
    }

    async verifiedPerson(email: string): Promise<{ id: string; name: string; email: string } | undefined> {
        return (await this.db.query<{ id: string; name: string; email: string }>('SELECT id::text AS id, name, email FROM app_user WHERE lower(email) = lower($1) AND email_verified ORDER BY created_at LIMIT 1', [email])).rows[0];
    }
}
