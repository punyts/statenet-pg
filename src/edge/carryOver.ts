import { dayKey, eventKey, set as setValue, SYSTEM_RECORDS, textKey, tokenKey } from '@punyts/statenet/edge';
import type { EdgeRecords, EdgeWrite } from '@punyts/statenet/edge';
import type { Database } from '../index.js';

/** The system records' field that says the carry-over ran */
const CARRIED = 'carriedOver';

type Row = Record<string, unknown>;

/** A write of a value read from a row, which JSON gave or a record shape built */
const set = (value: unknown, ...keys: readonly string[]): EdgeWrite => setValue(JSON.parse(JSON.stringify(value)) as Parameters<typeof setValue>[0], ...keys);

/** A value as JSON, with null and undefined fields left out (records never hold undefined) */
function clean(value: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null && field !== undefined));
}

const iso = (value: unknown): string | undefined => (value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : undefined);
const text = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value));

/**
 * Copies what the edge's old tables held into the edge's records, once (docs/design/edge-state.md, "Carry-over"):
 * people with their identities, orgs with their members, groups, invites, domains and policies, permissions, credits,
 * packs, connections, feedback, share answers, Magnetic's published pages, editor views, workspace stamps and the
 * audit log, with their ids. Owners keep the numbers the `statenet_owner` registry carried over. Sessions, device
 * links, agent tokens and pending sign-ins are not copied: people sign in again. Absent when no old tables are left,
 * and a no-op once the system records say it ran; `report` says how many owners it wrote and how many rows it left.
 * Only the database's own schema counts: a test schema searches `public` too, which may hold another database's old
 * tables. A later migration drops the tables
 */
export async function pgCarryOver(db: Database, report: (message: string, fields: Record<string, unknown>) => void): Promise<((records: EdgeRecords) => Promise<void>) | undefined> {
    if ((await db.query<{ found: string | null }>("SELECT to_regclass(format('%I.app_user', current_schema()))::text AS found")).rows[0]?.found == null) return undefined;
    return async (records) => {
        if ((await records.read(SYSTEM_RECORDS))[CARRIED] !== undefined) return;
        const rows = async (sql: string): Promise<Row[]> => (await db.query<Row>(sql)).rows;
        const byOwner = new Map<string, EdgeWrite[]>();
        // Rows of an owner the registry no longer has (a deleted org's audit, say) are left behind, not failing the start
        const known = new Set((await rows('SELECT id::text AS id FROM statenet_owner')).map((row) => String(row['id'])));
        let skipped = 0;
        const add = (owner: string, write: EdgeWrite): void => {
            if (!known.has(owner)) {
                skipped += 1;
                return;
            }
            const writes = byOwner.get(owner) ?? [];
            writes.push(write);
            byOwner.set(owner, writes);
        };

        // People and their identities
        for (const user of await rows('SELECT id::text, name, email, email_verified, picture, created_at FROM app_user')) {
            const id = String(user['id']);
            await records.register('user', id, id);
            known.add(id);
            add(id, set(clean({ name: user['name'], email: user['email'], emailVerified: user['email_verified'] === true, picture: user['picture'], createdAt: iso(user['created_at']) }), 'account'));
        }
        for (const identity of await rows('SELECT provider, subject, user_id::text, org_id::text, created_at FROM identity')) {
            add(String(identity['user_id']), set(clean({ provider: identity['provider'], subject: identity['subject'], orgId: identity['org_id'], createdAt: iso(identity['created_at']) }), 'identities', textKey(`${String(identity['provider'])}\n${String(identity['subject'])}`)));
        }

        // Orgs and what they hold, in the org's namespace
        const workspaceOf = new Map<string, string>();
        for (const org of await rows('SELECT o.id::text, o.slug, o.name, o.created_by::text, o.created_at, w.id::text AS workspace_id FROM org o LEFT JOIN workspace w ON w.org_id = o.id')) {
            const id = String(org['id']);
            const workspaceId = text(org['workspace_id']) ?? id;
            workspaceOf.set(workspaceId, id);
            await records.register('org', id, workspaceId);
            known.add(id);
            add(id, set(clean({ slug: org['slug'], name: org['name'], workspaceId, createdBy: org['created_by'], createdAt: iso(org['created_at']) }), 'org'));
        }
        const ownerOf = (workspaceId: string): string => workspaceOf.get(workspaceId) ?? workspaceId;
        for (const member of await rows('SELECT org_id::text, user_id::text, role, joined_at FROM org_member')) {
            add(String(member['org_id']), set({ role: String(member['role']), joinedAt: iso(member['joined_at']) ?? '' }, 'members', String(member['user_id'])));
        }
        const groupMembers = new Map<string, Record<string, true>>();
        for (const member of await rows('SELECT group_id::text, user_id::text FROM org_group_member')) {
            groupMembers.set(String(member['group_id']), { ...groupMembers.get(String(member['group_id'])), [String(member['user_id'])]: true });
        }
        for (const group of await rows('SELECT id::text, org_id::text, name, created_at, updated_at, scim, external_id FROM org_group')) {
            const members = groupMembers.get(String(group['id']));
            add(String(group['org_id']), set(clean({ name: group['name'], createdAt: iso(group['created_at']), updatedAt: iso(group['updated_at']), scim: group['scim'] === true ? true : undefined, externalId: group['external_id'], members }), 'groups', String(group['id'])));
        }
        const now = new Date();
        for (const invite of await rows('SELECT id::text, org_id::text, email, role, groups::text[] AS groups, token_hash, created_by::text, created_at, expires_at, accepted_at, accepted_by::text, declined_at FROM org_invite')) {
            const open = invite['accepted_at'] === null && invite['declined_at'] === null && (invite['expires_at'] as Date) > now;
            add(
                String(invite['org_id']),
                set(
                    clean({
                        email: invite['email'],
                        role: invite['role'],
                        groups: invite['groups'] ?? [],
                        tokenHash: invite['token_hash'],
                        createdBy: invite['created_by'],
                        createdAt: iso(invite['created_at']),
                        expiresAt: iso(invite['expires_at']),
                        open,
                        acceptedAt: iso(invite['accepted_at']),
                        acceptedBy: invite['accepted_by'],
                        declinedAt: iso(invite['declined_at'])
                    }),
                    'invites',
                    String(invite['id'])
                )
            );
        }
        for (const domain of await rows('SELECT org_id::text, domain, txt_token, created_at, verified_at FROM org_domain')) {
            add(String(domain['org_id']), set(clean({ domain: domain['domain'], txtToken: domain['txt_token'], createdAt: iso(domain['created_at']), verifiedAt: iso(domain['verified_at']) }), 'domains', textKey(String(domain['domain']))));
        }
        for (const policy of await rows('SELECT org_id::text, policy, updated_by::text, updated_at FROM org_policy')) {
            // requireSso is left off: the org's SSO, SAML and SCIM settings are not carried over, and it would refuse every sign-in
            const { requireSso: _, ...kept } = policy['policy'] as Record<string, unknown>;
            add(String(policy['org_id']), set(clean({ ...kept, updatedBy: policy['updated_by'], updatedAt: iso(policy['updated_at']) }), 'policy'));
        }

        // Permissions, in the namespace of the owner whose number they are under
        for (const permission of await rows(
            `SELECT p.id::text, o.id::text AS owner_id, p.pattern, p.subject, p.rights, p.parent::text, p.kind, p.made_by::text, p.created_at, p.until, p.revoked_at, p.revoked_by::text, p.token, p.label, p.last_used_at, p.request_days
               FROM permission p JOIN statenet_owner o ON o.number = p.owner`
        )) {
            const revokedAt = permission['revoked_at'] as Date | null;
            const token = text(permission['token']);
            add(
                String(permission['owner_id']),
                set(
                    clean({
                        pattern: permission['pattern'],
                        subject: permission['subject'],
                        rights: permission['rights'],
                        parent: permission['parent'],
                        kind: permission['kind'],
                        madeBy: permission['made_by'],
                        createdAt: iso(permission['created_at']),
                        until: iso(permission['until']),
                        revokedAt: iso(revokedAt),
                        revokedDay: revokedAt === null ? undefined : dayKey(revokedAt),
                        revokedBy: permission['revoked_by'],
                        token,
                        tokenHash: token === undefined ? undefined : tokenKey(token),
                        label: permission['label'],
                        lastUsedAt: iso(permission['last_used_at']),
                        requestDays: permission['request_days'] ?? undefined
                    }),
                    'permissions',
                    String(permission['id'])
                )
            );
        }

        // What people paid and bought, and the outside APIs a workspace calls (their secrets stay sealed as they were)
        for (const credit of await rows('SELECT id::text, user_id::text, kind, dollars::float8 AS dollars, provider, provider_ref, payment_intent, at, note, given_by::text FROM agent_credit')) {
            add(String(credit['user_id']), set(clean({ kind: credit['kind'], dollars: credit['dollars'], provider: credit['provider'], providerRef: credit['provider_ref'], paymentIntent: credit['payment_intent'], at: iso(credit['at']), note: credit['note'], givenBy: credit['given_by'] }), 'credits', String(credit['id'])));
        }
        for (const pack of await rows('SELECT owner_id::text, pack, licence, provider, provider_ref, subscription, payment_intent, bought_by::text, at, ended_at FROM pack_licence')) {
            add(
                ownerOf(String(pack['owner_id'])),
                set(clean({ pack: pack['pack'], licence: pack['licence'], provider: pack['provider'], providerRef: pack['provider_ref'], subscription: pack['subscription'], paymentIntent: pack['payment_intent'], boughtBy: pack['bought_by'], at: iso(pack['at']), endedAt: iso(pack['ended_at']) }), 'packs', textKey(String(pack['provider_ref'])))
            );
        }
        for (const connection of await rows('SELECT id::text, workspace_id::text, name, base_url, auth, secrets, endpoints, created_by::text, created_at, updated_at FROM connection')) {
            add(
                ownerOf(String(connection['workspace_id'])),
                set(
                    clean({ name: connection['name'], baseUrl: connection['base_url'], auth: connection['auth'], secrets: connection['secrets'], endpoints: connection['endpoints'], createdBy: connection['created_by'], createdAt: iso(connection['created_at']), updatedAt: iso(connection['updated_at']) }),
                    'connections',
                    String(connection['id'])
                )
            );
        }

        // Each person's answers and editor views, and each workspace's stamps
        for (const answer of await rows('SELECT user_id::text, app_id, answer, answered_at FROM share_answer')) {
            add(String(answer['user_id']), set({ appId: String(answer['app_id']), answer: String(answer['answer']), answeredAt: iso(answer['answered_at']) ?? '' }, 'shareAnswers', textKey(String(answer['app_id']))));
        }
        for (const view of await rows('SELECT user_id::text, app_id, view, value, kept_at FROM editor_view')) {
            add(String(view['user_id']), set(clean({ appId: view['app_id'], view: view['view'], value: view['value'], keptAt: iso(view['kept_at']) }), 'editorViews', textKey(`${String(view['app_id'])}\n${String(view['view'])}`)));
        }
        for (const stamp of await rows('SELECT workspace_id::text, name, value FROM workspace_stamp')) {
            add(ownerOf(String(stamp['workspace_id'])), set({ name: String(stamp['name']), value: stamp['value'] as object }, 'stamps', textKey(String(stamp['name']))));
        }

        // The system's records: feedback, published pages, and the audit log of what no org owns
        for (const item of await rows('SELECT id::text, user_id::text, kind, text, workspace_id::text, app_id::text, app_name, context, user_agent, at, status, handled_by::text, handled_at FROM feedback')) {
            add(
                SYSTEM_RECORDS,
                set(
                    clean({ userId: item['user_id'], kind: item['kind'], text: item['text'], workspaceId: item['workspace_id'], appId: item['app_id'], appName: item['app_name'], context: item['context'] ?? {}, userAgent: item['user_agent'], at: iso(item['at']), status: item['status'], handledBy: item['handled_by'], handledAt: iso(item['handled_at']) }),
                    'feedback',
                    String(item['id'])
                )
            );
        }
        for (const page of await rows('SELECT name, stamp, base, document, icons, parts, english, published_by::text, published_at FROM magnetic_page')) {
            add(SYSTEM_RECORDS, set({ name: String(page['name']), stamp: String(page['stamp']), base: String(page['base']), document: page['document'] as object, icons: page['icons'] as object, parts: page['parts'] as object, english: page['english'] as object, by: String(page['published_by']), at: iso(page['published_at']) ?? '' }, 'pages', textKey(String(page['name']))));
        }
        for (const event of await rows('SELECT id::text, org_id::text, workspace_id::text, actor_id::text, action, target_kind, target_id, detail, ip, at FROM audit_event ORDER BY id')) {
            const at = event['at'] as Date;
            add(
                text(event['org_id']) ?? SYSTEM_RECORDS,
                set(clean({ workspaceId: event['workspace_id'], actorId: event['actor_id'], action: event['action'], targetKind: event['target_kind'], targetId: event['target_id'], detail: event['detail'] ?? {}, ip: event['ip'], at: iso(at) }), 'audit', `${eventKey(at).slice(0, 18)}${String(event['id']).padStart(8, '0')}`)
            );
        }

        // One change per owner; the system's last, with the marker, so a failed run starts again
        for (const [owner, writes] of byOwner) if (owner !== SYSTEM_RECORDS) await records.change(owner, () => ({ writes, result: undefined }));
        const system = [...(byOwner.get(SYSTEM_RECORDS) ?? []), set(new Date().toISOString(), CARRIED)];
        await records.change(SYSTEM_RECORDS, () => ({ writes: system, result: undefined }));
        report('Edge tables carried over', { owners: byOwner.size, skipped });
    };
}
