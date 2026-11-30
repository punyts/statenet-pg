import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { createLocalNode, exportSeed, holdsUnder, installSeed, writeSeed } from '@punyts/statenet';
import type { Seed } from '@punyts/statenet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '../migrations.js';
import { createTestDatabase } from '../testing/testDatabase.js';
import type { TestDatabase } from '../testing/testDatabase.js';
import { PgEpochStorage, PgOwnershipStore } from './PgDirectory.js';

const WORKSPACE = 'c0000000-0000-4000-8000-0000000000bb';
let test: TestDatabase;
const folders: string[] = [];

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS]);
});

afterAll(async () => {
    for (const dir of folders) await rm(dir, { recursive: true, force: true });
    await test.drop();
});

const folder = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'pg-seed-'));
    folders.push(dir);
    return dir;
};

const filesUnder = async (dir: string): Promise<Map<string, Buffer>> => {
    const files = new Map<string, Buffer>();
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) files.set(relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'), await readFile(join(entry.parentPath, entry.name)));
    }
    return files;
};

const SEED: Seed = [
    { path: 'component/shop', state: { '@part': { id: 'a1', kind: 'apps', createdAt: '2026-11-29T00:00:00.000Z' }, title: 'Shop', screens: { home: { root: { component: 'panel' } } } } },
    { path: 'data/products', state: { '@part': { id: 'd1', kind: 'data', createdAt: '2026-11-29T00:00:00.000Z' }, model: 'product', data: { records: { oak: { price: 12 }, ash: { price: 9 } } } } },
    { path: 'theme/tide', state: { '@part': { id: 't1', kind: 'themes', createdAt: '2026-11-29T00:00:00.000Z' }, color: { accent: { base: '#1f5d5b' } } } }
];

describe('a seed over Postgres', () => {
    it('should install once through the owner node in one transaction, and export byte for byte as the seed it came from', async () => {
        // Arrange
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const local = createLocalNode({ storage, ownership: new PgOwnershipStore(test.db) });
        const seedDir = await folder();
        const exportDir = await folder();
        await writeSeed(seedDir, SEED);
        const target = { owner: '2', take: async (scope: Parameters<Awaited<ReturnType<typeof local.device>>['take']>[0]['scope']) => (await local.device('2')).take({ scope }), holdsAnything: () => holdsUnder((prefix) => storage.addresses(prefix), '2') };
        try {
            // Act
            const installed = await installSeed(SEED, target);
            await expect.poll(async () => (await storage.addresses('2/')).length, { timeout: 5000 }).toBe(3);
            const again = await installSeed(SEED, target);
            const count = await exportSeed(storage, '2', exportDir);

            // Assert
            expect(installed).toEqual({ result: 'installed', namespaces: 3 });
            expect(again).toEqual({ result: 'present' });
            expect(count).toBe(3);
            expect(await filesUnder(exportDir)).toEqual(await filesUnder(seedDir));
            expect(await storage.addresses('2/')).toEqual(['2/component/shop', '2/data/products', '2/theme/tide']);
            expect(await storage.addresses('2_')).toEqual([]);
        } finally {
            await local.stop();
        }
    });

    it('should read an export from one snapshot, which a save that lands meanwhile does not change', async () => {
        // Arrange
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const saved = (state: Record<string, never>) => ({ state, revision: 1, log: [], applied: [] });
        await storage.save('5/model/first', saved({}), 1);

        // Act
        const seen = await storage.snapshot('5/', async (view) => {
            const before = await view.addresses('5/');
            await storage.save('5/model/second', saved({}), 1);
            return { before, after: await view.addresses('5/') };
        });

        // Assert
        expect(seen).toEqual({ before: ['5/model/first'], after: ['5/model/first'] });
        expect(await storage.addresses('5/')).toEqual(['5/model/first', '5/model/second']);
    });
});
