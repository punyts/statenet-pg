import { createMemoryEpochStorage } from '@punyts/state-sync/authority';
import { createLocalNode } from '@punyts/statenet';
import type { AggregateStorageBackend, LocalNode } from '@punyts/statenet';
import { PgOwnershipStore } from '../index.js';
import type { TestDatabase } from '../testing/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { edgeTestDatabase } from '../edge/testing.js';
import { localClaims } from './LocalClaims.js';
import type { LocalClaims } from './LocalClaims.js';

let test: TestDatabase;
const stops: Array<() => Promise<void>> = [];

beforeAll(async () => {
    test = await edgeTestDatabase();
});

afterAll(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
    await test.drop();
});

/** Two servers on one database without a mesh, over one storage */
async function servers(): Promise<{ a: LocalNode; b: LocalNode; aClaims: LocalClaims; bClaims: LocalClaims }> {
    const storage = createMemoryEpochStorage() as unknown as AggregateStorageBackend;
    const make = (id: string): LocalNode => createLocalNode({ id, storage, ownership: new PgOwnershipStore(test.db), initial: () => ({}) });
    const a = make(`a-${Math.random().toString(36).slice(2, 8)}`);
    const b = make(`b-${Math.random().toString(36).slice(2, 8)}`);
    const aClaims = await localClaims(test.db, a.node, { waitMs: 5_000, yieldMs: 1_000 });
    const bClaims = await localClaims(test.db, b.node, { waitMs: 5_000, yieldMs: 1_000 });
    stops.push(async () => {
        await aClaims.close();
        await bClaims.close();
        await a.stop();
        await b.stop();
    });
    return { a, b, aClaims, bClaims };
}

describe('localClaims', () => {
    it('should hand a namespace to the server that asked, which keeps it while the holder waits out the yield', async () => {
        // Arrange
        const { a, aClaims, bClaims, b } = await servers();
        const address = 'alice/data/notes';
        await aClaims.node.write(address, { id: 'c1', base: 0, path: '$.n', op: 'set', value: 1 });

        // Act
        const taken = await bClaims.node.write(address, { id: 'c2', base: 1, path: '$.n', op: 'set', value: 2 });
        const owner = (await test.db.query<{ node: string; epoch: string }>('SELECT node, epoch FROM namespace_owner WHERE address = $1', [address])).rows[0];

        // Assert
        expect(taken.result).toBe('applied');
        expect(owner?.node).toBe(b.node.id);
        expect(await a.node.authorityOf(address)).toBeUndefined();
        expect(((await b.node.authorityOf(address))?.state() as { n?: number } | undefined)?.n).toBe(2);
    });
});
