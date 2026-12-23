import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyWrites, edgeAddress, LookupTaken, StateEdgeRecords } from '@punyts/statenet/edge';
import type { EdgeWrite, JsonObject } from '@punyts/statenet/edge';
import type { Authority } from '@punyts/state-sync/authority';
import { edgeTestDatabase } from '../edge/testing.js';
import type { TestDatabase } from '../testing/index.js';
import { PgEdgeRecordStorage, writeLookups } from './edgeRecords.js';

const WORKSPACE = 'c0000000-0000-4000-8000-0000000000e1';
let test: TestDatabase;

beforeAll(async () => {
    test = await edgeTestDatabase();
}, 60_000);

afterAll(async () => {
    await test.drop();
});

/**
 * An owner's edge authority as the records use it: its state in memory, saved with its lookup rows the way the
 * aggregate saves it, after a delay that leaves the window two changes at once can both start in
 */
function fakeAuthority(address: string, fail = false): Authority {
    let state: JsonObject = {};
    let pending: EdgeWrite[] = [];
    const at = (path: string): unknown => path.split('.').slice(1).reduce<unknown>((level, key) => (level as Record<string, unknown> | undefined)?.[key], state);
    return {
        get: (path: string) => at(path),
        writeAll: (writes: EdgeWrite[]) => {
            pending = [...pending, ...writes];
        },
        whenDurable: async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            if (fail) throw new Error('The save failed');
            state = applyWrites(state, pending);
            pending = [];
            await test.db.transaction((tx) => writeLookups(tx, address, state));
        }
    } as unknown as Authority;
}

/** The records of owners numbered by their ids, over Postgres and the given authorities */
function recordsOver(authorities: Map<string, Authority>): StateEdgeRecords {
    const numbers = { ensure: async () => undefined, nameOf: async (owner: string) => owner, idOfName: async () => WORKSPACE };
    return new StateEdgeRecords(new PgEdgeRecordStorage(test.db), numbers as never, async (address) => authorities.get(address));
}

/** A change that links an identity to the owner */
const linkIdentity = (subject: string) => () => ({ writes: [{ path: '$.identities.li', op: 'set' as const, value: { provider: 'linkedin', subject } }], result: 'linked' });

describe('StateEdgeRecords over Postgres', () => {
    it('should let one of two owners claiming one unique key at once take it, and refuse the other with LookupTaken', async () => {
        // Arrange
        const authorities = new Map([edgeAddress('101'), edgeAddress('102')].map((address) => [address, fakeAuthority(address)]));
        const records = recordsOver(authorities);

        // Act
        const outcomes = await Promise.allSettled([records.change('101', linkIdentity('same')), records.change('102', linkIdentity('same'))]);
        const rows = (await test.db.query<{ address: string }>("SELECT address FROM state_lookup WHERE name = 'identity' AND key = $1", ['linkedin\nsame'])).rows;

        // Assert
        const won = outcomes.findIndex((outcome) => outcome.status === 'fulfilled');
        const lost = outcomes.find((outcome) => outcome.status === 'rejected');
        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
        expect(lost?.status === 'rejected' && lost.reason).toBeInstanceOf(LookupTaken);
        expect(rows).toEqual([{ address: edgeAddress(won === 0 ? '101' : '102') }]);
    });

    it('should give up the claim of a change that was not saved, so another owner can take the key', async () => {
        // Arrange
        const authorities = new Map([
            [edgeAddress('201'), fakeAuthority(edgeAddress('201'), true)],
            [edgeAddress('202'), fakeAuthority(edgeAddress('202'))]
        ]);
        const records = recordsOver(authorities);
        const failed = await records.change('201', linkIdentity('freed')).catch((error: unknown) => error);

        // Act
        const result = await records.change('202', linkIdentity('freed'));

        // Assert
        expect(failed).toBeInstanceOf(Error);
        expect(failed).not.toBeInstanceOf(LookupTaken);
        expect(result).toBe('linked');
    });
});
