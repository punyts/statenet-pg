import { report } from '@punyts/core';
import type { Database } from '../../index.js';
import { type AgentSpend, type BudgetLimits, type BudgetRefusal, type ChargeDetail, DEFAULT_BUDGETS, ledgerTokens, type BudgetStore } from '@punyts/statenet/edge';


/**
 * What agent turns have cost, as a ledger of requests (`agent_request`), each with the workspace that pays: a person's
 * own (their credit, `agent_credit`) or an org's (its monthly budget, the server's month and the day's limit per
 * person). The turn that crosses a limit finishes, and the next is refused
 */
export class Budgets implements BudgetStore {
    constructor(
        private readonly db: Database,
        readonly limits: BudgetLimits = DEFAULT_BUDGETS,
        private readonly now: () => Date = () => new Date()
    ) {}

    private bounds(): { day: Date; month: Date } {
        const now = this.now();
        return { day: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())), month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) };
    }

    /**
     * What the user has spent today (wherever), in their own workspace ever, and the server this UTC month, and what the
     * user bought or was given (less refunds)
     */
    async spent(userId: string): Promise<AgentSpend> {
        const { day, month } = this.bounds();
        const row = (
            await this.db.query<{ today: number | null; own: number | null; month: number | null; credit: string | null }>(
                `SELECT (SELECT sum(dollars) FROM agent_request WHERE user_id = $1 AND at >= $2) AS today,
                        (SELECT sum(dollars) FROM agent_request WHERE user_id = $1 AND workspace_id = $1) AS own,
                        (SELECT sum(dollars) FROM agent_request WHERE at >= $3) AS month,
                        (SELECT sum(dollars) FROM agent_credit WHERE user_id = $1) AS credit`,
                [userId, day, month]
            )
        ).rows[0];
        return { today: Number(row?.today ?? 0), own: Number(row?.own ?? 0), month: Number(row?.month ?? 0), credit: Math.max(0, Number(row?.credit ?? 0)) };
    }

    /**
     * Whether the user may start a turn in the workspace now: in their own, while what they bought or were given lasts;
     * in an org's, within the day's limit per person and the server's month (the org's own budget is the edge's check).
     * The decision is reported under `statenet-pg.budget` (never the amounts)
     */
    async check(userId: string, workspaceId: string): Promise<BudgetRefusal> {
        const { decision, refusal } = await this.decide(userId, workspaceId);
        report('statenet-pg.budget', 'Budget checked', { userId, decision });
        return refusal;
    }

    private async decide(userId: string, workspaceId: string): Promise<{ decision: 'allowed' | 'no-credit' | 'credit-used' | 'monthly' | 'daily'; refusal: BudgetRefusal }> {
        const spent = await this.spent(userId);
        const still = ' Everything else still works: your apps, editing by hand and sharing.';
        if (workspaceId === userId) {
            const buy = this.limits.canBuy === true ? ' Add some under Agent use on Your apps.' : '';
            if (spent.credit === 0) return { decision: 'no-credit', refusal: `The agent in your own apps runs on agent use you add, and you have none.${buy}${still}` };
            if (spent.own >= spent.credit) return { decision: 'credit-used', refusal: `You have used the agent use you added.${buy}${still}` };
            return { decision: 'allowed', refusal: undefined };
        }
        if (spent.month >= this.limits.monthly) return { decision: 'monthly', refusal: 'The agent budget of this server is used for this month. Everything else still works, and the agent will be back next month.' };
        if (this.limits.dailyPerUser !== undefined && spent.today >= this.limits.dailyPerUser) return { decision: 'daily', refusal: "You have used today's agent budget. Everything else still works, and the agent will be back tomorrow (UTC)." };
        return { decision: 'allowed', refusal: undefined };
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
        report('statenet-pg.budget', 'Budget charged', { userId, ...(detail.model !== undefined && { model: detail.model }) });
        await this.db.query(
            `INSERT INTO agent_request (user_id, workspace_id, app_id, model, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, web_searches, dollars, at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
                userId,
                detail.workspaceId ?? userId,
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
