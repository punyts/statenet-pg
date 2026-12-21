import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TestDatabase } from '../../testing/index.js';
import { edgeTestDatabase } from '../testing.js';
import { Budgets } from './Budgets.js';
import { costOf, MODEL_PRICES, UNLISTED_PRICE } from '@punyts/statenet/edge';

describe('Budgets', () => {
    let test: TestDatabase;
    let now: Date;
    const clock = (): Date => now;

    beforeEach(async () => {
        test = await edgeTestDatabase();
        now = new Date('2026-11-09T10:00:00Z');
    });

    afterEach(async () => {
        await test.drop();
    });

    it('should price a request by its tokens, cached ones included', () => {
        expect(costOf('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(4);
        expect(costOf('claude-sonnet-5-5', { input_tokens: 0, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 })).toBeCloseTo(10.1);
    });

    it('should price a model without a row at or above every listed model and tier, in each column', () => {
        // Arrange
        const columns = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
        const listed = Object.values(MODEL_PRICES).flatMap((price) => [price, ...(price.longPrompt === undefined ? [] : [price.longPrompt.price])]);

        // Act
        const unknown = costOf('claude-unknown', { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 });

        // Assert
        for (const column of columns) for (const price of listed) expect(UNLISTED_PRICE[column]).toBeGreaterThanOrEqual(price[column]);
        expect(UNLISTED_PRICE).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
        expect(unknown).toBeCloseTo(5 + 25 + 0.5 + 6.25, 10);
    });

    it("should keep each model's prices as the pricing page lists them", () => {
        // Act
        const prices = Object.fromEntries(Object.entries(MODEL_PRICES).map(([model, price]) => [model, price]));

        // Assert
        expect(prices).toEqual({
            'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
            'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
            'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
            'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
            'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
            'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longPrompt: { above: 100_000, price: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } } }
        });
    });

    it('should price a Haiku request whose prompt passes 100,000 tokens, cache reads and writes counted, at the long-prompt prices', () => {
        // Arrange
        const short = { input_tokens: 40_000, output_tokens: 1_000, cache_read_input_tokens: 60_000 };
        const long = { ...short, cache_creation_input_tokens: 1 };

        // Act
        const atShort = costOf('claude-haiku-5-5', short);
        const atLong = costOf('claude-haiku-5-5', long);

        // Assert
        expect(atShort).toBeCloseTo((40_000 * 0.1 + 1_000 * 0.5 + 60_000 * 0.01) / 1e6, 10);
        expect(atLong).toBeCloseTo((40_000 * 0.5 + 1_000 * 2.5 + 60_000 * 0.05 + 1 * 0.625) / 1e6, 10);
    });

    it('should price a request with iterations as the sum of them, each at its own model, and add its web searches', () => {
        // Arrange: Opus 5.5 declined and another model answered; the top-level counts are the answer's alone
        const usage = {
            input_tokens: 2_000,
            output_tokens: 500,
            server_tool_use: { web_search_requests: 1 },
            iterations: [
                { type: 'message', model: 'claude-opus-5-5', input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
                { type: 'fallback_message', model: 'claude-sonnet-5-5', input_tokens: 2_000, output_tokens: 500, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0 },
                { type: 'compaction', input_tokens: 300, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
            ]
        };

        // Act
        const dollars = costOf('claude-opus-5-5', usage);

        // Assert
        const opus = (1_000 * 4 + 100 * 20) / 1e6;
        const sonnet = (2_000 * 2 + 500 * 10 + 10_000 * 0.1) / 1e6;
        const compaction = (300 * 4 + 30 * 20) / 1e6;
        expect(dollars).toBeCloseTo(opus + sonnet + compaction + 0.01, 10);
    });

    it('should add $10 for every 1,000 web searches to the price of a request, and keep the count in the ledger', async () => {
        // Arrange
        const budgets = new Budgets(test.db, { dailyPerUser: 10, monthly: 100 }, clock);
        const usage = { input_tokens: 1_000_000, output_tokens: 0, server_tool_use: { web_search_requests: 3 } };

        // Act
        const dollars = costOf('claude-opus-5-5', usage);
        const noSearch = costOf('claude-opus-5-5', { ...usage, server_tool_use: null });
        await budgets.charge(U1, dollars, { model: 'claude-opus-5-5', usage });
        await budgets.charge(U2, noSearch, { model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 } });

        // Assert
        expect(dollars).toBeCloseTo(4.03);
        expect(noSearch).toBeCloseTo(4);
        const rows = (await test.db.query('SELECT user_id, web_searches FROM agent_request ORDER BY id')).rows;
        expect(rows).toEqual([
            { user_id: U1, web_searches: 3 },
            { user_id: U2, web_searches: null }
        ]);
    });

    it('should keep in the ledger the tokens of every iteration of a request, as its dollars count them', async () => {
        // Arrange: Opus 5.5 declined and Sonnet 5.5 answered; the top-level counts are the answer's alone
        const budgets = new Budgets(test.db, { dailyPerUser: 10, monthly: 100 }, clock);
        const usage = {
            input_tokens: 2_000,
            output_tokens: 500,
            cache_read_input_tokens: 10_000,
            cache_creation_input_tokens: 0,
            iterations: [
                { type: 'message', model: 'claude-opus-5-5', input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 3_000 },
                { type: 'fallback_message', model: 'claude-sonnet-5-5', input_tokens: 2_000, output_tokens: 500, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0 }
            ]
        };

        // Act
        await budgets.charge(U1, costOf('claude-sonnet-5-5', usage), { model: 'claude-sonnet-5-5', usage });

        // Assert
        const rows = (await test.db.query('SELECT model, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens FROM agent_request')).rows;
        expect(rows).toEqual([{ model: 'claude-sonnet-5-5', input_tokens: 3_000, output_tokens: 600, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 3_000 }]);
    });

    const U1 = '00000000-0000-4000-8000-0000000000a1';
    const U2 = '00000000-0000-4000-8000-0000000000a2';
    const U3 = '00000000-0000-4000-8000-0000000000a3';

    /** A workspace of an org, which pays for the turns in it */
    const ORG = '00000000-0000-4000-8000-0000000000b1';

    it("should refuse a user over the day's budget in an org's apps until the next UTC day", async () => {
        // Arrange
        const budgets = new Budgets(test.db, { dailyPerUser: 1, monthly: 100 }, clock);

        // Act
        const first = await budgets.check(U1, ORG);
        await budgets.charge(U1, 0.6, { workspaceId: ORG });
        const under = await budgets.check(U1, ORG);
        await budgets.charge(U1, 0.6, { workspaceId: ORG });
        const over = await budgets.check(U1, ORG);
        const other = await budgets.check(U2, ORG);
        now = new Date('2026-11-10T00:00:01Z');
        const tomorrow = await budgets.check(U1, ORG);

        // Assert
        expect([first, under, other, tomorrow]).toEqual([undefined, undefined, undefined, undefined]);
        expect(over).toMatch(/today's agent budget/);
    });

    it("should refuse turns in orgs' apps once the server's month is spent, and keep it in the ledger", async () => {
        // Arrange
        const budgets = new Budgets(test.db, { dailyPerUser: 10, monthly: 3 }, clock);

        // Act
        await budgets.charge(U1, 2, { workspaceId: ORG, model: 'claude-haiku-5-5', usage: { input_tokens: 10, output_tokens: 5 } });
        await budgets.charge(U2, 1, { workspaceId: ORG });
        const refusal = await budgets.check(U3, ORG);
        const spent = await new Budgets(test.db, { dailyPerUser: 10, monthly: 3 }, clock).spent(U1);

        // Assert
        expect(refusal).toMatch(/used for this month/);
        expect(spent).toEqual({ today: 2, own: 0, month: 3, credit: 0 });
        const rows = (await test.db.query('SELECT user_id, model, input_tokens, dollars FROM agent_request ORDER BY id')).rows;
        expect(rows).toEqual([
            { user_id: U1, model: 'claude-haiku-5-5', input_tokens: 10, dollars: 2 },
            { user_id: U2, model: null, input_tokens: null, dollars: 1 }
        ]);
    });

    it('should let a person use the agent in their own apps only on what they bought or were given, whatever the day or month', async () => {
        // Arrange
        const budgets = new Budgets(test.db, { dailyPerUser: 1, monthly: 3, canBuy: true }, clock);

        // Act
        const none = await budgets.check(U1, U1);
        await test.db.query("INSERT INTO agent_credit (id, user_id, kind, dollars, provider, provider_ref) VALUES (gen_random_uuid(), $1, 'payment', 5, 'stripe', 'cs_1')", [U1]);
        const bought = await budgets.check(U1, U1);
        await budgets.charge(U1, 4, { workspaceId: U1 });
        const pastTheDay = await budgets.check(U1, U1);
        await budgets.charge(U1, 1.5, { workspaceId: U1 });
        const used = await budgets.check(U1, U1);

        // Assert
        expect(none).toBe('The agent in your own apps runs on agent use you add, and you have none. Add some under Agent use on Your apps. Everything else still works: your apps, editing by hand and sharing.');
        expect([bought, pastTheDay]).toEqual([undefined, undefined]);
        expect(used).toContain('You have used the agent use you added.');
        expect(await budgets.spent(U1)).toEqual({ today: 5.5, own: 5.5, month: 5.5, credit: 5 });
    });

    it('should count only this month toward the monthly budget, and only their own workspace toward their credit', async () => {
        // Arrange
        const budgets = new Budgets(test.db, { dailyPerUser: 10, monthly: 100 }, clock);

        // Act
        await budgets.charge(U1, 1, { workspaceId: U1 });
        now = new Date('2026-12-01T10:00:00Z');
        await budgets.charge(U1, 2, { workspaceId: ORG });

        // Assert
        expect(await budgets.spent(U1)).toEqual({ today: 2, own: 1, month: 2, credit: 0 });
    });
});
