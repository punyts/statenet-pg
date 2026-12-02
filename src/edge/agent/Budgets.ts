import { report } from '@punyts/core';
import type { Database } from '../../index.js';
import { betaPlaceOf, betaTaken } from '../beta/Beta.js';

/** The tokens of one sampling of a request: the request itself, or one entry of its `usage.iterations` */
export interface IterationTokens {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_creation_input_tokens?: number | null;
    readonly cache_read_input_tokens?: number | null;
}

/** The tokens of one model request, as the Claude API reports them in `usage` */
export interface TokenUsage extends IterationTokens {
    /** The server tools the request ran; web searches are billed apart from tokens */
    readonly server_tool_use?: { readonly web_search_requests?: number | null } | null;
    /**
     * Each sampling the request billed, when it had more than the one that answered: a declined attempt and the
     * fallback model's answer (`fallback_message`), the turns of a server tool loop, a compaction. Each names its
     * model, or none for the request's own
     */
    readonly iterations?: ReadonlyArray<IterationTokens & { readonly type: string; readonly model?: string | null }> | null;
}

/** Dollars per million tokens */
export interface ModelPrice {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    /** A five-minute cache write */
    readonly cacheWrite: number;
    /** Prices for a prompt longer than `above` tokens (its input, cache reads and cache writes together), when they differ */
    readonly longPrompt?: { readonly above: number; readonly price: Omit<ModelPrice, 'longPrompt'> };
}

/**
 * The first-party prices of the models Magnetic offers and of the models `fallbacks: "default"` may answer with
 * (Opus 5 and Opus 4.8 for Opus 5.5, Sonnet 5 for Sonnet 5.5), from Anthropic's pricing page
 * (https://platform.claude.com/docs/en/about-claude/pricing, checked 2026-11-28). Only Haiku 5.5 has a long-prompt tier
 */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longPrompt: { above: 100_000, price: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } } }
};

/**
 * The price of a model without a row: the highest figure of each column over every listed model and tier, so a model
 * the API answers with that is not listed is never priced below one that is
 */
export const UNLISTED_PRICE: Omit<ModelPrice, 'longPrompt'> = (() => {
    const prices = Object.values(MODEL_PRICES).flatMap((price) => [price, ...(price.longPrompt === undefined ? [] : [price.longPrompt.price])]);
    const most = (column: 'input' | 'output' | 'cacheRead' | 'cacheWrite'): number => Math.max(...prices.map((price) => price[column]));
    return { input: most('input'), output: most('output'), cacheRead: most('cacheRead'), cacheWrite: most('cacheWrite') };
})();

/** Dollars per web search (`web_search`), on top of the tokens its results add: $10 per 1,000 */
export const WEB_SEARCH_PRICE = 0.01;

/** What the tokens of one sampling cost on a model: a model without a row is priced at `UNLISTED_PRICE` */
function tokensCost(model: string, tokens: IterationTokens): number {
    const listed: ModelPrice = MODEL_PRICES[model] ?? UNLISTED_PRICE;
    const cacheWrite = tokens.cache_creation_input_tokens ?? 0;
    const cacheRead = tokens.cache_read_input_tokens ?? 0;
    const prompt = tokens.input_tokens + cacheWrite + cacheRead;
    const price = listed.longPrompt !== undefined && prompt > listed.longPrompt.above ? listed.longPrompt.price : listed;
    return (tokens.input_tokens * price.input + tokens.output_tokens * price.output + cacheWrite * price.cacheWrite + cacheRead * price.cacheRead) / 1_000_000;
}

/**
 * What one request cost, in dollars: its tokens, and its web searches. A request with `usage.iterations` is the sum of
 * its samplings, each at its own model's prices (a fallback: the declined attempt at the requested model's, the answer
 * at the fallback model's), since the top-level counts of a fallback cover only the attempt that answered. A model without a row
 * is priced at `UNLISTED_PRICE`, so a budget never runs long. Fetched pages are input tokens and cost nothing more
 */
export function costOf(model: string, usage: TokenUsage): number {
    const iterations = usage.iterations ?? [];
    const tokens = iterations.length === 0 ? tokensCost(model, usage) : iterations.reduce((sum, iteration) => sum + tokensCost(iteration.model ?? model, iteration), 0);
    return tokens + (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_PRICE;
}

/**
 * The tokens a request billed, for the ledger: the top-level counts, or with `usage.iterations` the sum of its
 * iterations, since the top-level counts of a fallback cover only the attempt that answered
 */
export function ledgerTokens(usage: TokenUsage): Required<IterationTokens> {
    const iterations = usage.iterations ?? [];
    const samplings: readonly IterationTokens[] = iterations.length === 0 ? [usage] : iterations;
    const sum = (count: (tokens: IterationTokens) => number | null | undefined): number => samplings.reduce((total, tokens) => total + (count(tokens) ?? 0), 0);
    return {
        input_tokens: sum((tokens) => tokens.input_tokens),
        output_tokens: sum((tokens) => tokens.output_tokens),
        cache_creation_input_tokens: sum((tokens) => tokens.cache_creation_input_tokens),
        cache_read_input_tokens: sum((tokens) => tokens.cache_read_input_tokens)
    };
}

export interface BudgetLimits {
    /** Dollars each user may spend on agent turns per UTC day; undefined for no daily limit */
    readonly dailyPerUser?: number | undefined;
    /** Dollars each user may spend on agent turns ever, such as a beta's one-time allowance; undefined for none */
    readonly perUserTotal?: number | undefined;
    /**
     * Only the first this many people (by when they first signed in) get `perUserTotal`; the others start with none and
     * may buy agent use. Undefined for everyone
     */
    readonly allowanceUsers?: number | undefined;
    /**
     * The slug of the beta org (docs/design/magnetic-beta.md): only those holding one of its first `allowanceUsers`
     * places get `perUserTotal`, instead of the first people to sign in
     */
    readonly betaOrg?: string | undefined;
    /** Dollars the whole server may spend per UTC month */
    readonly monthly: number;
    /** True when people can buy more agent use (Agent use on Your apps): the refusals say where */
    readonly canBuy?: boolean | undefined;
}

export const DEFAULT_BUDGETS: BudgetLimits = { dailyPerUser: 1, monthly: 100 };

/** Why a turn may not start, said to the person; or `undefined` when it may */
export type BudgetRefusal = string | undefined;

/** Where a request was spent, for the spend ledger */
export interface ChargeDetail {
    readonly workspaceId?: string;
    readonly appId?: string;
    readonly model?: string;
    readonly usage?: TokenUsage;
}

/**
 * What agent turns have cost, as a ledger of requests (`agent_request`): summed per user per UTC day and in total per
 * UTC month. A turn may start while both are under their limits; the turn that crosses a limit finishes, and the next
 * is refused
 */
export class Budgets {
    constructor(
        private readonly db: Database,
        readonly limits: BudgetLimits = DEFAULT_BUDGETS,
        private readonly now: () => Date = () => new Date()
    ) {}

    private bounds(): { day: Date; month: Date } {
        const now = this.now();
        return { day: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())), month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) };
    }

    /** What the user has spent today and ever, the server this month, and what the user bought (less refunds) */
    async spent(userId: string): Promise<{ today: number; total: number; month: number; bought: number }> {
        const { day, month } = this.bounds();
        const row = (
            await this.db.query<{ today: number | null; total: number | null; month: number | null; bought: string | null }>(
                `SELECT (SELECT sum(dollars) FROM agent_request WHERE user_id = $1 AND at >= $2) AS today,
                        (SELECT sum(dollars) FROM agent_request WHERE user_id = $1) AS total,
                        (SELECT sum(dollars) FROM agent_request WHERE at >= $3) AS month,
                        (SELECT sum(dollars) FROM agent_credit WHERE user_id = $1) AS bought`,
                [userId, day, month]
            )
        ).rows[0];
        return { today: Number(row?.today ?? 0), total: Number(row?.total ?? 0), month: Number(row?.month ?? 0), bought: Math.max(0, Number(row?.bought ?? 0)) };
    }

    /**
     * The one-time allowance of a person: `perUserTotal`, or nothing when only the first `allowanceUsers` people get it
     * and they are not among them. Undefined when agent use has no limit per person
     */
    async allowanceOf(userId: string): Promise<number | undefined> {
        const allowance = this.limits.perUserTotal;
        const first = this.limits.allowanceUsers;
        if (allowance === undefined) return undefined;
        if (this.limits.betaOrg !== undefined) {
            const place = await betaPlaceOf(this.db, this.limits.betaOrg, userId);
            return place !== undefined && (first === undefined || place <= first) ? allowance : 0;
        }
        if (first === undefined) return allowance;
        // Those who signed in before them, in the order they first did (the id breaks a tie)
        const before = (
            await this.db.query<{ before: number }>(
                'SELECT count(*)::int AS before FROM app_user other, app_user me WHERE me.id = $1 AND (other.created_at, other.id) < (me.created_at, me.id)',
                [userId]
            )
        ).rows[0]?.before;
        return before !== undefined && before < first ? allowance : 0;
    }

    /** Whether the user may start a turn now; the decision is reported under `magnetic.budget` (never the amounts) */
    async check(userId: string): Promise<BudgetRefusal> {
        const { decision, refusal } = await this.decide(userId);
        report('magnetic.budget', 'Budget checked', { userId, decision });
        return refusal;
    }

    private async decide(userId: string): Promise<{ decision: 'allowed' | 'monthly' | 'bought-used' | 'no-allowance' | 'allowance-used' | 'daily'; refusal: BudgetRefusal }> {
        const spent = await this.spent(userId);
        const allowance = await this.allowanceOf(userId);
        // Spending what they bought: the daily limit and the server's month limit what the operator gives away, so
        // they do not stop paid use
        const paying = allowance !== undefined && spent.bought > 0 && spent.total >= allowance;
        const buy = this.limits.canBuy === true ? ' Add more under Agent use on Your apps.' : '';
        if (!paying && spent.month >= this.limits.monthly) return { decision: 'monthly', refusal: `Magnetic has used its agent budget for this month. Everything else still works, and the agent will be back next month.${buy}` };
        if (allowance !== undefined && spent.total >= allowance + spent.bought)
            return spent.bought > 0
                ? { decision: 'bought-used', refusal: `You have used the agent use you added.${buy} Everything else still works: your apps, editing by hand and sharing.` }
                : allowance === 0
                  ? { decision: 'no-allowance', refusal: `${await this.noAllowance()}${buy} Everything else still works: your apps, editing by hand and sharing.` }
                  : { decision: 'allowance-used', refusal: `You have used your $${allowance} of agent use.${buy} Everything else still works: your apps, editing by hand and sharing.` };
        if (!paying && this.limits.dailyPerUser !== undefined && spent.today >= this.limits.dailyPerUser) return { decision: 'daily', refusal: "You have used today's agent budget. Everything else still works, and the agent will be back tomorrow (UTC)." };
        return { decision: 'allowed', refusal: undefined };
    }

    /** Whether every place that comes with the allowance is taken (without a beta org: someone has none, so they are) */
    async allowanceFull(): Promise<boolean> {
        const first = this.limits.allowanceUsers;
        if (this.limits.betaOrg === undefined) return first !== undefined;
        return first !== undefined && (await betaTaken(this.db, this.limits.betaOrg)) >= first;
    }

    /** Why someone has no free agent use: the beta is full, or (with places left) they did not join through its link */
    private async noAllowance(): Promise<string> {
        const first = this.limits.allowanceUsers;
        if (this.limits.betaOrg === undefined) return `The free agent use of this beta went to its first ${first} people.`;
        if (await this.allowanceFull()) return `The beta has reached its ${first} people, who each got $${this.limits.perUserTotal} of free agent use. We’ll contact you when we run the next beta test.`;
        return 'The free agent use of this beta comes with a place in it.';
    }

    /** What the agent has spent in a workspace (an org's) this UTC month */
    async workspaceSpent(workspaceId: string): Promise<number> {
        const { month } = this.bounds();
        return (await this.db.query<{ spent: number | null }>('SELECT sum(dollars) AS spent FROM agent_request WHERE workspace_id = $1 AND at >= $2', [workspaceId, month])).rows[0]?.spent ?? 0;
    }

    /** What the agent has spent in a workspace this UTC month, by person and app, the most first */
    async workspaceSpend(workspaceId: string): Promise<Array<{ readonly userId: string; readonly appId: string | null; readonly dollars: number; readonly requests: number }>> {
        const { month } = this.bounds();
        const rows = (
            await this.db.query<{ user_id: string; app_id: string | null; dollars: number; requests: number }>(
                'SELECT user_id, app_id, sum(dollars) AS dollars, count(*)::int AS requests FROM agent_request WHERE workspace_id = $1 AND at >= $2 GROUP BY user_id, app_id ORDER BY sum(dollars) DESC',
                [workspaceId, month]
            )
        ).rows;
        return rows.map((row) => ({ userId: row.user_id, appId: row.app_id, dollars: Number(row.dollars), requests: row.requests }));
    }

    /**
     * Adds what a request cost. Its token columns are the sum of every sampling the request billed, as its dollars are
     * (`ledgerTokens`); its model is the one that answered
     */
    async charge(userId: string, dollars: number, detail: ChargeDetail = {}): Promise<void> {
        const usage = detail.usage === undefined ? undefined : ledgerTokens(detail.usage);
        report('magnetic.budget', 'Budget charged', { userId, ...(detail.model !== undefined && { model: detail.model }) });
        await this.db.query(
            `INSERT INTO agent_request (user_id, workspace_id, app_id, model, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, web_searches, dollars, at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
                userId,
                detail.workspaceId ?? null,
                detail.appId ?? null,
                detail.model ?? null,
                usage?.input_tokens ?? null,
                usage?.output_tokens ?? null,
                usage?.cache_creation_input_tokens ?? null,
                usage?.cache_read_input_tokens ?? null,
                detail.usage?.server_tool_use?.web_search_requests ?? null,
                dollars,
                this.now()
            ]
        );
    }
}
