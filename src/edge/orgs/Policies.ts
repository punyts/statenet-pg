import { report } from '@punyts/core';
import type { Database } from '../../index.js';
import { atLeast, audit, MAGNETIC, OrgError } from './Orgs.js';
import type { OrgRole } from './Orgs.js';

/** What an org allows, beyond roles and access lists */
export interface OrgPolicy {
    /** Whether the org's members may keep apps in their own workspace; default on */
    readonly personalWorkspaces: boolean;
    /** Whether share links to the org's apps open for people outside the org; default off */
    readonly externalLinks: boolean;
    /** Whether someone with a verified email at a verified domain of the org joins it as a member when they sign in; default off */
    readonly autoJoin: boolean;
    /** Whether people at the org's verified domains may sign in only through its own provider; default off */
    readonly requireSso: boolean;
    /** Whether grants of the members' state in the org's apps may go only to people in the org; default off */
    readonly grantsInOrg: boolean;
    /** Whether the org's apps may call outside APIs through its connections; default on */
    readonly connections: boolean;
    /** Whether the agent may use the web tools the server offers (web_fetch, web_search) in the org's apps; default on */
    readonly agentWeb: boolean;
    /** The only host names (and their subdomains) the agent's web tools reach in the org's apps; absent for any */
    readonly agentWebDomains?: readonly string[];
    /** The agent models the org's people may pick in its apps; absent for every model the server offers */
    readonly agentModels?: readonly string[];
    /** Days chats in the org's apps, and the state of people no longer in the org, are kept; absent to keep them */
    readonly retentionDays?: number;
    /** Dollars the agent may spend in the org's apps per UTC month; absent for no org limit (each person's own still holds) */
    readonly monthlyBudget?: number;
    /** Whether people's devices may take write tokens over the org's state (docs/design/statenet-write-token.md); default on */
    readonly deviceTokens: boolean;
    /** The most hours a token taken for offline use lasts, 1 to 24; absent for the server's 24 */
    readonly tokenOfflineHours?: number;
}

export const DEFAULT_POLICY: OrgPolicy = { personalWorkspaces: true, externalLinks: false, autoJoin: false, requireSso: false, grantsInOrg: false, connections: true, agentWeb: true, deviceTokens: true };

/** A change of policies: a value to set, or `null` to go back to the default */
export type PolicyChange = { -readonly [K in keyof OrgPolicy]?: OrgPolicy[K] | null };

const SWITCHES = ['personalWorkspaces', 'externalLinks', 'autoJoin', 'requireSso', 'grantsInOrg', 'connections', 'agentWeb', 'deviceTokens'] as const;

/** The most host names in `agentWebDomains`: the API's domain lists grow every web request */
export const MAX_WEB_DOMAINS = 50;
/**
 * A public host name in lower-case ASCII: two or more labels of letters, digits and inner hyphens, the last letters
 * only or an internationalised name in its `xn--` form (no IP address, no single-label name)
 */
const HOST_NAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** Whether a text is a host name the web tools may be narrowed to, such as `docs.example.com` */
export function isWebDomain(text: string): boolean {
    return HOST_NAME.test(text) && !text.endsWith('.localhost') && !text.endsWith('.local') && !text.endsWith('.internal');
}

/**
 * The policies stored for an org, over the defaults; anything unreadable is left at its default, but for the agent's
 * sites, which fail closed: an entry that is not a host name is dropped, and a list with none left turns the web tools
 * off rather than letting them reach any site
 */
function policyOf(stored: unknown, orgId: string): OrgPolicy {
    const record = typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};
    const policy: { -readonly [K in keyof OrgPolicy]: OrgPolicy[K] } = { ...DEFAULT_POLICY };
    for (const name of SWITCHES) if (typeof record[name] === 'boolean') policy[name] = record[name];
    if (Array.isArray(record['agentModels']) && record['agentModels'].every((model) => typeof model === 'string')) policy.agentModels = record['agentModels'];
    if (record['agentWebDomains'] !== undefined) {
        const listed: unknown[] = Array.isArray(record['agentWebDomains']) ? record['agentWebDomains'] : [record['agentWebDomains']];
        const kept = listed.filter((domain): domain is string => typeof domain === 'string' && isWebDomain(domain));
        // The count only, never the entries
        if (kept.length < listed.length) report('magnetic.orgs', 'Org policy lists agent sites that are not host names', { orgId, dropped: listed.length - kept.length });
        if (kept.length > 0) policy.agentWebDomains = kept;
        else if (listed.length > 0) policy.agentWeb = false;
    }
    if (typeof record['retentionDays'] === 'number') policy.retentionDays = record['retentionDays'];
    if (typeof record['monthlyBudget'] === 'number') policy.monthlyBudget = record['monthlyBudget'];
    if (typeof record['tokenOfflineHours'] === 'number') policy.tokenOfflineHours = record['tokenOfflineHours'];
    return policy;
}

/**
 * Each org's policies (`org_policy`). Admins change them, except `requireSso`, which only owners change as they manage
 * the org's sign-in. Every change is written to the audit log. The policies are enforced where they apply: sign-in
 * (`requireSso`, `autoJoin`), share links (`externalLinks`), making apps (`personalWorkspaces`), calls to outside APIs (`connections`), agent turns
 * (`agentModels`, `monthlyBudget`, `agentWeb`, `agentWebDomains`), the retention sweep (`retentionDays`) and write tokens
 * (`deviceTokens`, `tokenOfflineHours`)
 */
export class OrgPolicies {
    constructor(
        private readonly db: Database,
        /** The models the server offers, which an org may narrow */
        private readonly models: () => readonly string[],
        /** Removes namespaces of a workspace whole, through the aggregate (docs/design/statenet-network.md, S11) */
        private readonly removeState: (workspaceId: string, addresses: readonly string[]) => Promise<void>
    ) {}

    async get(orgId: string): Promise<OrgPolicy> {
        return policyOf((await this.db.query<{ policy: unknown }>('SELECT policy FROM org_policy WHERE org_id = $1', [orgId])).rows[0]?.policy, orgId);
    }

    /** The policies of every org a person is in, by org id */
    async ofMember(userId: string): Promise<Map<string, OrgPolicy>> {
        const rows = (await this.db.query<{ org_id: string; policy: unknown }>('SELECT m.org_id, p.policy FROM org_member m LEFT JOIN org_policy p ON p.org_id = m.org_id WHERE m.user_id = $1', [userId])).rows;
        return new Map(rows.map((row) => [row.org_id, policyOf(row.policy, row.org_id)]));
    }

    /** Changes some policies; answers them all as they are now. `MAGNETIC` is the server, giving its own orgs their first policies */
    async set(actorId: string | typeof MAGNETIC, orgId: string, change: PolicyChange): Promise<OrgPolicy> {
        const checked = this.checked(change);
        const by = actorId === MAGNETIC ? undefined : actorId;
        return this.db.transaction(async (tx) => {
            const role: OrgRole | undefined = by === undefined ? 'owner' : (await tx.query<{ role: OrgRole }>('SELECT role FROM org_member WHERE org_id = $1 AND user_id = $2 FOR UPDATE', [orgId, by])).rows[0]?.role;
            if (role === undefined) throw new OrgError(404, 'No such org.');
            if (!atLeast(role, 'admin')) throw new OrgError(403, 'Your role in the org does not allow this.');
            if (checked.requireSso !== undefined && role !== 'owner') throw new OrgError(403, 'Only an owner can change how people sign in.');
            const stored = (await tx.query<{ policy: Record<string, unknown> }>('SELECT policy FROM org_policy WHERE org_id = $1 FOR UPDATE', [orgId])).rows[0]?.policy ?? {};
            const next: Record<string, unknown> = { ...stored };
            for (const [name, value] of Object.entries(checked)) {
                if (value === null) delete next[name];
                else next[name] = value;
            }
            await tx.query(
                `INSERT INTO org_policy (org_id, policy, updated_by, updated_at) VALUES ($1, $2, $3, now())
                 ON CONFLICT (org_id) DO UPDATE SET policy = EXCLUDED.policy, updated_by = EXCLUDED.updated_by, updated_at = now()`,
                [orgId, JSON.stringify(next), by ?? null]
            );
            await audit(tx, { orgId, ...(by !== undefined && { actorId: by }), action: 'policy.changed', targetKind: 'org', targetId: orgId, detail: checked });
            return policyOf(next, orgId);
        });
    }

    /** The change, each value checked; refuses one that is not a policy or not a value it can take */
    private checked(change: PolicyChange): PolicyChange {
        const out: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(change)) {
            if (value === undefined) continue;
            if ((SWITCHES as readonly string[]).includes(name)) {
                if (value !== null && typeof value !== 'boolean') throw new OrgError(400, `${name} is on or off.`);
            } else if (name === 'agentModels') {
                if (value !== null && (!Array.isArray(value) || value.length === 0 || !value.every((model) => typeof model === 'string' && this.models().includes(model))))
                    throw new OrgError(400, `Choose one or more of the models this server offers: ${this.models().join(', ')}.`);
            } else if (name === 'agentWebDomains') {
                if (value !== null && (!Array.isArray(value) || value.length === 0 || value.length > MAX_WEB_DOMAINS || !value.every((domain) => typeof domain === 'string' && isWebDomain(domain)) || new Set(value).size !== value.length))
                    throw new OrgError(400, `List 1 to ${MAX_WEB_DOMAINS} different host names, such as docs.example.com (no scheme, path or IP address), or none for any.`);
            } else if (name === 'retentionDays') {
                if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 3650)) throw new OrgError(400, 'Keep data for 1 to 3650 days, or leave it unset to keep it.');
            } else if (name === 'monthlyBudget') {
                if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000)) throw new OrgError(400, 'A monthly budget is 0 to 1,000,000 dollars, or unset for none.');
            } else if (name === 'tokenOfflineHours') {
                if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 24)) throw new OrgError(400, 'An offline write token lasts 1 to 24 hours, or unset for 24.');
            } else throw new OrgError(400, `There is no policy ${name}.`);
            out[name] = value;
        }
        return out as PolicyChange;
    }

    /**
     * Applies each org's `retentionDays`: deletes the chats of its apps older than that, and the instances and person
     * records of people no longer in the org not changed for that long, through the aggregate. Answers how many chat
     * entries and namespaces went
     */
    async applyRetention(now: Date = new Date()): Promise<number> {
        const orgs = (
            await this.db.query<{ org_id: string; workspace_id: string; days: number }>(
                "SELECT p.org_id, w.id AS workspace_id, (p.policy->>'retentionDays')::int AS days FROM org_policy p JOIN workspace w ON w.org_id = p.org_id WHERE p.policy ? 'retentionDays'"
            )
        ).rows;
        let removed = 0;
        for (const org of orgs) {
            const cutoff = new Date(now.getTime() - org.days * 86_400_000);
            const { chats, gone } = await this.db.transaction(
                async (tx) => {
                    const deleted = (await tx.query('DELETE FROM chat_entry WHERE workspace_id = $1 AND at < $2', [org.workspace_id, cutoff])).rowCount ?? 0;
                    // The state of people no longer in the org (and the workspace's own preview state) not changed since the cutoff
                    const addresses = (
                        await tx.query<{ address: string }>(
                            `SELECT address FROM namespace_head WHERE workspace_id = $1 AND updated_at < $2 AND split_part(address, '/', 2) = 'instance'
                                AND split_part(address, '/', 1) NOT IN (SELECT u.owner_number::text FROM org_member m JOIN app_user u ON u.id = m.user_id WHERE m.org_id = $3)`,
                            [org.workspace_id, cutoff, org.org_id]
                        )
                    ).rows.map((row) => row.address);
                    return { chats: deleted, gone: addresses };
                },
                { workspaceIds: [org.workspace_id] }
            );
            await this.removeState(org.workspace_id, gone);
            removed += chats + gone.length;
        }
        return removed;
    }
}
