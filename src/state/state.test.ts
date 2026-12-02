import { FencedError } from '@punyts/state-sync/authority';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STATENET_PG_MIGRATIONS } from '../migrations.js';
import { createTestDatabase } from '../testing/testDatabase.js';
import type { TestDatabase } from '../testing/testDatabase.js';
import { PgStateStore } from './PgStateStore.js';

const WORKSPACE = 'e0000000-0000-4000-8000-000000000005';
const APP = 'f0000000-0000-4000-8000-000000000006';
const ADDRESS = `${WORKSPACE}/apps/${APP}`;

let test: TestDatabase;
const store = new PgStateStore();
const place = { workspaceId: WORKSPACE, address: ADDRESS };
const inWorkspace = <T>(work: Parameters<TestDatabase['db']['transaction']>[0]): Promise<T> => test.db.transaction(work, { workspaceIds: [WORKSPACE] }) as Promise<T>;
const changes = async (): Promise<Array<{ revision: number; path: string; op: string }>> =>
    (await test.db.query<{ revision: string; path: string; op: string }>('SELECT revision, path, op FROM state_change WHERE address = $1 ORDER BY revision, seq', [ADDRESS])).rows.map((row) => ({ ...row, revision: Number(row.revision) }));

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

describe('PgStateStore', () => {
    it('should read a namespace back in the key order it was written in, a row per top-level key and per record', async () => {
        // Arrange
        const state = { theme: { active: { mode: 'dark' } }, route: { screen: 'b' }, data: { mine: { z: { n: 1 }, a: { n: 2 }, m: { n: 3 } } } };

        // Act
        await inWorkspace((tx) => store.write(tx, place, '', state));
        const read = await inWorkspace<Awaited<ReturnType<PgStateStore['read']>>>((tx) => store.read(tx, ADDRESS));
        const rows = (await test.db.query<{ path: string }>('SELECT path FROM state_node WHERE address = $1 ORDER BY path', [ADDRESS])).rows.map((row) => row.path);

        // Assert
        expect(JSON.stringify(read.value)).toBe(JSON.stringify(state));
        expect(rows).toEqual(['data', 'data.mine', 'data.mine.a', 'data.mine.m', 'data.mine.z', 'route', 'theme']);
        expect(read.revision).toBe(1);
    });

    it('should rewrite and log only the row a change touches, and take no revision for a write that changes nothing', async () => {
        // Arrange
        const before = await changes();

        // Act
        await inWorkspace((tx) => store.write(tx, place, 'data.mine', { z: { n: 1 }, a: { n: 20 }, m: { n: 3 } }));
        const same = await inWorkspace<number>((tx) => store.write(tx, place, 'data.mine', { z: { n: 1 }, a: { n: 20 }, m: { n: 3 } }));

        // Assert
        expect((await changes()).slice(before.length)).toEqual([{ revision: 2, path: 'data.mine.a', op: 'set' }]);
        expect(same).toBe(2);
    });

    it('should keep the actor of a write on the rows it changed and in their log rows', async () => {
        // Arrange: a namespace of its own, written once
        const address = `${WORKSPACE}/apps/actors`;
        const own = { workspaceId: WORKSPACE, address };
        await inWorkspace((tx) => store.write(tx, own, '', { data: { mine: { z: { n: 1 }, a: { n: 2 } } } }));
        const actors = async () =>
            (await test.db.query<{ path: string; actor: string | null }>('SELECT path, actor FROM state_change WHERE address = $1 AND revision = (SELECT max(revision) FROM state_change WHERE address = $1) ORDER BY seq', [address])).rows;

        // Act
        await inWorkspace((tx) => store.write(tx, own, 'data.mine', { z: { n: 1 }, a: { n: 21 } }, { actor: '1000000007' }));
        const logged = await actors();
        const row = (await test.db.query<{ actor: string | null }>('SELECT actor FROM state_node WHERE address = $1 AND path = $2', [address, 'data.mine.a'])).rows[0];
        const untouched = (await test.db.query<{ actor: string | null }>('SELECT actor FROM state_node WHERE address = $1 AND path = $2', [address, 'data.mine.z'])).rows[0];

        // Assert
        expect(logged).toEqual([{ path: 'data.mine.a', actor: '1000000007' }]);
        expect(row?.actor).toBe('1000000007');
        expect(untouched?.actor).toBeNull();
    });

    it('should replace the top-level keys of a whole write and leave the ones it keeps', async () => {
        // Act
        await inWorkspace((tx) => store.write(tx, place, '', { route: { screen: 'c' } }, { keep: ['data'] }));
        const read = await inWorkspace<Awaited<ReturnType<PgStateStore['read']>>>((tx) => store.read(tx, ADDRESS));

        // Assert
        expect(read.value).toEqual({ route: { screen: 'c' }, data: { mine: { z: { n: 1 }, a: { n: 20 }, m: { n: 3 } } } });
    });

    it('should show a namespace to the transactions of its workspace only, for a role without BYPASSRLS', async () => {
        // Arrange
        await test.db.query('DO $$ BEGIN CREATE ROLE punyts_rls_test NOLOGIN NOSUPERUSER NOBYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$');
        await test.db.query(`GRANT USAGE ON SCHEMA ${test.schema} TO punyts_rls_test`);
        await test.db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${test.schema} TO punyts_rls_test`);
        const readAs = (workspaceId: string) =>
            test.db.transaction(
                async (tx) => {
                    await tx.query('SET LOCAL ROLE punyts_rls_test');
                    return store.read(tx, ADDRESS);
                },
                { workspaceIds: [workspaceId] }
            );

        // Act
        const other = await readAs('a0000000-0000-4000-8000-000000000009');
        const own = await readAs(WORKSPACE);

        // Assert
        expect(other.value).toBeUndefined();
        expect(own.value).toBeDefined();
    });
});
