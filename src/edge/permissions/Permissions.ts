import { randomUUID } from 'node:crypto';
import { patternContains, patternCovers, type PathPattern } from '@punyts/state';
import { grantPattern } from '@punyts/state-sync/authority';
import type { Database, Queryable } from '../../index.js';
import { audit } from '../orgs/Orgs.js';
import { type AuditEntry, groupSubject, type Holder, type MakeInput, MAX_DEPTH, membersSubject, ORG_ROLES, type OrgRole, ownerSubject, type Permission, PermissionError, type PermissionFilter, type PermissionKind, type PermissionStore, type Right, RIGHTS } from '@punyts/statenet/edge';

export interface PermissionRow {
    id: string;
    owner: string;
    pattern: string;
    subject: string;
    rights: Right[];
    parent: string | null;
    kind: PermissionKind;
    made_by: string | null;
    created_at: Date;
    until: Date | null;
    revoked_at: Date | null;
    revoked_by: string | null;
    token: string | null;
    label: string | null;
    last_used_at: Date | null;
    request_days: number | null;
}

export const PERMISSION_COLUMNS = 'p.id::text, p.owner::text, p.pattern, p.subject, p.rights, p.parent::text, p.kind, p.made_by::text, p.created_at, p.until, p.revoked_at, p.revoked_by::text, p.token, p.label, p.last_used_at, p.request_days';

export function permissionOf(row: PermissionRow): Permission {
    return {
        id: row.id,
        owner: row.owner,
        pattern: row.pattern,
        subject: row.subject,
        rights: row.rights,
        ...(row.parent !== null && { parent: row.parent }),
        kind: row.kind,
        ...(row.made_by !== null && { madeBy: row.made_by }),
        createdAt: row.created_at.toISOString(),
        ...(row.until !== null && { until: row.until.toISOString() }),
        ...(row.revoked_at !== null && { revokedAt: row.revoked_at.toISOString() }),
        ...(row.revoked_by !== null && { revokedBy: row.revoked_by }),
        ...(row.token !== null && { token: row.token }),
        ...(row.label !== null && { label: row.label }),
        ...(row.last_used_at !== null && { lastUsedAt: row.last_used_at.toISOString() }),
        ...(row.request_days !== null && { requestDays: row.request_days })
    };
}

/** The condition on `p` a filter is, with its parameters */
function whereOf(filter: PermissionFilter): { readonly where: string; readonly params: unknown[] } {
    const params: unknown[] = [];
    const terms: string[] = [];
    const param = (value: unknown): string => {
        params.push(value);
        return `$${params.length}`;
    };
    if (filter.owner !== undefined) terms.push(/^[0-9]+$/.test(filter.owner) ? `p.owner = ${param(filter.owner)}::numeric` : 'false');
    if (filter.pattern !== undefined) terms.push(`p.pattern = ${param(filter.pattern)}`);
    if (filter.datasets === true) terms.push("p.pattern LIKE '$.data.%'");
    if (filter.subject !== undefined) terms.push(`p.subject = ${param(filter.subject)}`);
    if (filter.kinds !== undefined) terms.push(`p.kind = ANY(${param(filter.kinds)}::text[])`);
    if (filter.madeBy !== undefined) terms.push(`p.made_by::text = ${param(filter.madeBy)}`);
    if (filter.right !== undefined) terms.push(`${param(filter.right)} = ANY(p.rights)`);
    if (filter.live === true || filter.holdingAt !== undefined) terms.push('p.revoked_at IS NULL');
    if (filter.holdingAt !== undefined) terms.push(`(p.until IS NULL OR p.until > ${param(filter.holdingAt)})`);
    let where = terms.length === 0 ? 'true' : terms.join(' AND ');
    if (filter.newestFirst === true) where += ' ORDER BY p.created_at DESC, p.id';
    if (filter.limit !== undefined) where += ` LIMIT ${param(filter.limit)}`;
    return { where, params };
}

/** Whether an entry holds at a time: not revoked, not past its `until` */
const holds = (entry: Pick<Permission, 'revokedAt' | 'until'>, now: Date): boolean => entry.revokedAt === undefined && (entry.until === undefined || Date.parse(entry.until) > now.getTime());

/** A pattern of the table, read by @punyts/state's matcher; an error for one that is not a pattern */
export function compiled(pattern: string): PathPattern {
    const read = grantPattern(pattern);
    if (read === undefined) throw new PermissionError(400, `${pattern} is not a path pattern.`);
    return read;
}

/**
 * The permission table (docs/design/statenet-permissions.md, S14b): every right Magnetic gives is an entry here, and
 * `allows` is the one check. An entry passed on is never wider than its parent, revoking one revokes everything passed
 * on from it, and none is ever deleted. Every method takes the transaction to work in, or works in the one the table
 * is bound to (`transaction`), or on its own
 */
export class Permissions implements PermissionStore {
    constructor(
        private readonly db: Database,
        private readonly now: () => Date = () => new Date(),
        /** The transaction the table is bound to */
        private readonly tx?: Queryable
    ) {}

    at(now: Date): Permissions {
        return new Permissions(this.db, () => now, this.tx);
    }

    transaction<T>(work: (table: Permissions) => Promise<T>): Promise<T> {
        if (this.tx !== undefined) return work(this);
        return this.db.transaction((tx) => work(new Permissions(this.db, this.now, tx)));
    }

    /** The entries a filter takes */
    held(filter: PermissionFilter, tx: Queryable = this.tx ?? this.db): Promise<Permission[]> {
        const { where, params } = whereOf(filter);
        return this.find(where, params, tx);
    }

    /** Revokes every live entry a filter takes, with everything passed on from them */
    revokeAll(filter: PermissionFilter, by: string | undefined, tx: Queryable = this.tx ?? this.db): Promise<string[]> {
        const { newestFirst: _newest, limit: _limit, ...taken } = filter;
        const { where, params } = whereOf(taken);
        return this.revokeWhere(where, params, by, tx);
    }

    /** The entries under an owner's tree and the ones a person made, newest first, without the ones that come with an org or an app */
    sharedBy(owner: string, userId: string, tx: Queryable = this.tx ?? this.db): Promise<Permission[]> {
        return this.find("(p.owner::text = $1 OR p.made_by::text = $2) AND p.kind NOT IN ('admins', 'creator', 'bound') ORDER BY p.created_at DESC, p.id LIMIT 500", [owner, userId.toLowerCase()], tx);
    }

    /** The ids of the entries revoked after a time */
    async revokedSince(since: Date, tx: Queryable = this.tx ?? this.db): Promise<string[]> {
        return (await tx.query<{ id: string }>('SELECT id::text FROM permission WHERE revoked_at IS NOT NULL AND revoked_at > $1', [since])).rows.map((row) => row.id);
    }

    /** Sets how long requests wait on the live `bound` entries of a pattern */
    async setRequestDays(owner: string, pattern: string, days: number, tx: Queryable = this.tx ?? this.db): Promise<void> {
        await tx.query("UPDATE permission SET request_days = $3 WHERE kind = 'bound' AND owner::text = $1 AND pattern = $2 AND revoked_at IS NULL", [owner, pattern, days]);
    }

    /** Gives whoever made an app its management (a `creator` entry), once */
    async ensureCreator(owner: string, pattern: string, userId: string, tx: Queryable = this.tx ?? this.db): Promise<void> {
        const number = (await tx.query<{ number: string }>('SELECT owner_number::text AS number FROM app_user WHERE id::text = $1', [userId])).rows[0]?.number;
        if (number === undefined) return;
        const subject = ownerSubject(number);
        const held = await this.find("p.owner = $1::numeric AND p.pattern = $2 AND p.subject = $3 AND p.kind = 'creator' AND p.revoked_at IS NULL", [owner, pattern, subject], tx);
        if (held.length === 0) await this.make({ owner, pattern, subject, rights: ['read', 'write', 'share'], kind: 'creator', madeBy: userId }, tx);
    }

    /** Writes one event to the org's audit log, in the table's transaction when it is in one */
    async audit(entry: AuditEntry, tx: Queryable = this.tx ?? this.db): Promise<void> {
        await audit(tx, entry);
    }

    /** The owner number of a person, an org, or a workspace (its owner's) by id */
    async numberOf(id: string, tx: Queryable = this.tx ?? this.db): Promise<string | undefined> {
        return (await tx.query<{ number: string }>('SELECT number::text FROM statenet_owner WHERE id::text = $1 OR workspace_id::text = $1 ORDER BY kind DESC LIMIT 1', [id.toLowerCase()])).rows[0]?.number;
    }

    /** The workspace that is an owner number's tree */
    async workspaceOf(number: string, tx: Queryable = this.tx ?? this.db): Promise<string | undefined> {
        return (await tx.query<{ id: string }>('SELECT coalesce(workspace_id, id)::text AS id FROM statenet_owner WHERE number = $1::bigint', [number])).rows[0]?.id;
    }

    /** One entry by id */
    async get(id: string, tx: Queryable = this.tx ?? this.db): Promise<Permission | undefined> {
        if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
        const row = (await tx.query<PermissionRow>(`SELECT ${PERMISSION_COLUMNS} FROM permission p WHERE p.id = $1`, [id])).rows[0];
        return row === undefined ? undefined : permissionOf(row);
    }

    /** Which of these entries are revoked (revoking an entry revokes everything passed on from it) */
    async revokedAmong(ids: readonly string[], tx: Queryable = this.tx ?? this.db): Promise<ReadonlySet<string>> {
        const valid = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
        if (valid.length === 0) return new Set();
        return new Set((await tx.query<{ id: string }>('SELECT id::text AS id FROM permission WHERE id = ANY($1::uuid[]) AND revoked_at IS NOT NULL', [valid])).rows.map((row) => row.id));
    }

    /** Entries matching a condition on `p` */
    async find(where: string, params: readonly unknown[], tx: Queryable = this.tx ?? this.db): Promise<Permission[]> {
        return (await tx.query<PermissionRow>(`SELECT ${PERMISSION_COLUMNS} FROM permission p WHERE ${where}`, params)).rows.map(permissionOf);
    }

    /**
     * Makes an entry. One passed on must come from an entry that holds, all of whose ancestors hold, under the same
     * owner, with a pattern its parent's contains, no more rights and no later `until`; its `until` is cut to its
     * parent's
     */
    async make(input: MakeInput, tx: Queryable = this.tx ?? this.db): Promise<Permission> {
        const now = this.now();
        const pattern = compiled(input.pattern);
        if (input.rights.length === 0 || !input.rights.every((right) => (RIGHTS as readonly string[]).includes(right))) throw new PermissionError(400, 'Rights are read, request, write and share.');
        if (!/^[0-9]+$/.test(input.owner)) throw new PermissionError(400, 'An entry is under an owner number.');
        let until = input.until;
        if (input.parent !== undefined) {
            const chain = await this.chain(input.parent, tx);
            const parent = chain[0];
            if (parent === undefined || !chain.every((entry) => holds(entry, now))) throw new PermissionError(404, 'That grant is not there any more.');
            if (chain.length >= MAX_DEPTH) throw new PermissionError(400, 'That grant was passed on too many times.');
            if (parent.owner !== input.owner || !patternContains(compiled(parent.pattern), pattern) || !input.rights.every((right) => parent.rights.includes(right))) {
                throw new PermissionError(403, 'A grant passed on can only be narrower than the one it came from.');
            }
            if (parent.until !== undefined && (until === undefined || Date.parse(parent.until) < until.getTime())) until = new Date(parent.until);
        }
        const id = input.id ?? randomUUID();
        const row = (
            await tx.query<PermissionRow>(
                `INSERT INTO permission AS p (id, owner, pattern, subject, rights, parent, kind, made_by, created_at, until, token, label, request_days)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${PERMISSION_COLUMNS}`,
                [id, input.owner, input.pattern, input.subject, input.rights, input.parent ?? null, input.kind, input.madeBy ?? null, now, until ?? null, input.token ?? null, input.label ?? null, input.requestDays ?? null]
            )
        ).rows[0] as PermissionRow;
        return permissionOf(row);
    }

    /**
     * Revokes an entry and everything passed on from it that still holds; answers the ids revoked. A person's access to
     * an owner's apps ending (an `opened` or `access.*` entry) ends their `bound` entries under that owner too
     * (`endBound`)
     */
    async revoke(id: string, by: string | undefined, tx: Queryable = this.tx ?? this.db): Promise<string[]> {
        const rows = (
            await tx.query<{ id: string; owner: string; subject: string; kind: string }>(
                `WITH RECURSIVE tree AS (SELECT id FROM permission WHERE id = $1 UNION SELECT p.id FROM permission p JOIN tree ON p.parent = tree.id)
                 UPDATE permission SET revoked_at = $2, revoked_by = $3 WHERE id IN (SELECT id FROM tree) AND revoked_at IS NULL RETURNING id::text, owner::text, subject, kind`,
                [id, this.now(), by ?? null]
            )
        ).rows;
        const revoked = rows.map((row) => row.id);
        const access = new Map(rows.filter((row) => row.kind === 'opened' || row.kind.startsWith('access.')).map((row) => [`${row.owner} ${row.subject}`, row]));
        for (const { owner, subject } of access.values()) revoked.push(...(await this.endBound(owner, subject, by, tx)));
        return revoked;
    }

    /**
     * Revokes a person's `bound` entries under an owner (docs/design/statenet-requests.md) unless they still hold an
     * `opened` or `access.*` entry there: they write the owner's datasets only while they can open its apps. Answers
     * the ids revoked
     */
    async endBound(owner: string, subject: string, by: string | undefined, tx: Queryable = this.tx ?? this.db): Promise<string[]> {
        return (
            await tx.query<{ id: string }>(
                `UPDATE permission b SET revoked_at = $3, revoked_by = $4
                 WHERE b.kind = 'bound' AND b.owner = $1::numeric AND b.subject = $2 AND b.revoked_at IS NULL
                   AND NOT EXISTS (SELECT 1 FROM permission k WHERE k.owner = b.owner AND k.subject = b.subject AND (k.kind = 'opened' OR k.kind LIKE 'access.%')
                                   AND k.revoked_at IS NULL AND (k.until IS NULL OR k.until > $3))
                 RETURNING b.id::text`,
                [owner, subject, this.now(), by ?? null]
            )
        ).rows.map((row) => row.id);
    }

    /** Revokes every entry matching a condition on `p`, with everything passed on from them */
    async revokeWhere(where: string, params: readonly unknown[], by: string | undefined, tx: Queryable = this.tx ?? this.db): Promise<string[]> {
        const ids = (await tx.query<{ id: string }>(`SELECT p.id::text FROM permission p WHERE p.revoked_at IS NULL AND ${where}`, params)).rows.map((row) => row.id);
        const revoked: string[] = [];
        for (const id of ids) revoked.push(...(await this.revoke(id, by, tx)));
        return revoked;
    }

    /** An entry and its ancestors, the entry first */
    async chain(id: string, tx: Queryable = this.tx ?? this.db): Promise<Permission[]> {
        if (!/^[0-9a-f-]{36}$/i.test(id)) return [];
        return (
            await tx.query<PermissionRow & { depth: number }>(
                `WITH RECURSIVE up AS (SELECT p.*, 0 AS depth FROM permission p WHERE p.id = $1
                                      UNION ALL SELECT p.*, up.depth + 1 FROM permission p JOIN up ON p.id = up.parent WHERE up.depth < ${MAX_DEPTH + 1})
                 SELECT ${PERMISSION_COLUMNS}, p.depth FROM up p ORDER BY p.depth`,
                [id]
            )
        ).rows.map(permissionOf);
    }

    /** Who a person is to the table */
    async holder(userId: string, tx: Queryable = this.tx ?? this.db): Promise<Holder | undefined> {
        const number = (await tx.query<{ number: string }>('SELECT owner_number::text AS number FROM app_user WHERE id::text = $1', [userId])).rows[0]?.number;
        if (number === undefined) return undefined;
        const orgs = (
            await tx.query<{ number: string; role: OrgRole }>('SELECT o.owner_number::text AS number, m.role FROM org_member m JOIN org o ON o.id = m.org_id WHERE m.user_id::text = $1', [userId])
        ).rows;
        const groups = (
            await tx.query<{ number: string; id: string }>(
                'SELECT o.owner_number::text AS number, g.id::text FROM org_group_member gm JOIN org_group g ON g.id = gm.group_id JOIN org o ON o.id = g.org_id WHERE gm.user_id::text = $1',
                [userId]
            )
        ).rows;
        const subjects = [ownerSubject(number), 'everyone'];
        const orgSubjects = new Map<string, string>();
        for (const org of orgs) {
            orgSubjects.set(ownerSubject(org.number), org.number);
            subjects.push(ownerSubject(org.number), membersSubject(org.number));
            // a role reaches every role below it
            for (const role of ORG_ROLES.slice(ORG_ROLES.indexOf(org.role))) subjects.push(membersSubject(org.number, role));
        }
        for (const group of groups) subjects.push(groupSubject(group.number, group.id));
        return { userId, number, subjects, orgSubjects };
    }

    /**
     * The entries that give a person something at a path of an owner's tree now: their subject is the person, an org
     * they act for (outside its own tree), a membership, role or group of theirs, or everyone; their pattern covers the
     * path; they and their ancestors hold
     */
    async holding(holder: Holder, owner: string, path: string, tx: Queryable = this.tx ?? this.db): Promise<Permission[]> {
        const now = this.now();
        const subjects = holder.subjects.filter((subject) => holder.orgSubjects.get(subject) !== owner);
        const candidates = (
            await this.find('p.owner = $1::numeric AND p.subject = ANY($2::text[]) AND p.revoked_at IS NULL AND (p.until IS NULL OR p.until > $3)', [owner, subjects, now], tx)
        ).filter((entry) => {
            const pattern = grantPattern(entry.pattern);
            return pattern !== undefined && patternCovers(pattern, path);
        });
        const held: Permission[] = [];
        for (const entry of candidates) {
            if (entry.parent === undefined || (await this.chain(entry.parent, tx)).every((ancestor) => holds(ancestor, now))) held.push(entry);
        }
        return held;
    }

    /** `allows(subject, owner, path, right)`: the owner holds everything; anyone else needs an entry that holds */
    async allows(userId: string, owner: string, path: string, right: Right, tx: Queryable = this.tx ?? this.db): Promise<boolean> {
        const holder = await this.holder(userId, tx);
        if (holder === undefined) return false;
        if (holder.number === owner) return true;
        return (await this.holding(holder, owner, path, tx)).some((entry) => entry.rights.includes(right));
    }

    /** Records that an entry was used to sign a token */
    async used(id: string, tx: Queryable = this.tx ?? this.db): Promise<void> {
        await tx.query('UPDATE permission SET last_used_at = $2 WHERE id = $1', [id, this.now()]);
    }
}
