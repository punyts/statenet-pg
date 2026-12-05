import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FencedError, OwnerNode } from '@punyts/state-sync/authority';
import type { Change } from '@punyts/state-sync';
import type { StoredNamespace, StoredRequest } from '@punyts/state-sync/authority';
import { STATENET_PG_MIGRATIONS } from '../migrations.js';
import { createTestDatabase } from '../testing/testDatabase.js';
import type { TestDatabase } from '../testing/testDatabase.js';
import { HISTORY_WINDOW, PgDirectory, PgEpochStorage, PgOwnershipStore } from './PgDirectory.js';

const WORKSPACE = 'b0000000-0000-4000-8000-0000000000aa';
let test: TestDatabase;
let counter = 0;
const change = (path: string, value: unknown): Change => ({ id: `c${++counter}`, path, op: 'set', value: value as never, base: 0 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
    test = await createTestDatabase([STATENET_PG_MIGRATIONS]);
});

afterAll(async () => {
    await test.drop();
});

describe('PgOwnershipStore', () => {
    it('should give a namespace one owner at a time: taken, refused while its lease runs, handed off by epoch, taken over once it lapses', async () => {
        // Arrange
        const store = new PgOwnershipStore(test.db);
        const address = 'u1/a1/user';

        // Act
        const first = await store.take(address, 'a', 60_000);
        const refused = await store.take(address, 'b', 60_000);
        const staleRenew = await store.renew('a', [{ address, epoch: 7 }], 60_000);
        const renewed = await store.renew('a', [{ address, epoch: 1 }, { address: 'u1/a1/none', epoch: 1 }], 60_000);
        const handedOff = await store.take(address, 'b', 30, first?.epoch);
        await pause(80);
        const takenOver = await store.take(address, 'c', 60_000);

        // Assert
        expect(first).toMatchObject({ node: 'a', epoch: 1 });
        expect(refused).toBeUndefined();
        expect(staleRenew).toEqual([]);
        expect(renewed).toEqual([address]);
        expect(handedOff).toMatchObject({ node: 'b', epoch: 2 });
        expect(takenOver).toMatchObject({ node: 'c', epoch: 3 });
    });
});

describe('PgDirectory', () => {
    it('should list the nodes that heartbeat, and take out the ones that stopped', async () => {
        // Arrange
        const directory = new PgDirectory(test.db);
        await directory.register({ id: 'node-a', role: 'owner', region: 'eu' });
        await directory.register({ id: 'node-b', role: 'relay', parent: 'node-a' });
        await test.db.query("UPDATE statenet_node SET heartbeat_at = now() - interval '1 minute' WHERE id = 'node-b'");

        // Act
        const beat = await directory.heartbeat('node-a');
        const swept = await directory.sweep(10_000);

        // Assert
        expect(beat).toBe(true);
        expect(swept).toEqual(['node-b']);
        expect((await directory.nodes()).map((node) => node.id)).toEqual(['node-a']);
        expect(await directory.heartbeat('node-b')).toBe(false);
    });

    it("should keep a node's group, and list none for a node without one", async () => {
        // Arrange
        const directory = new PgDirectory(test.db);
        await test.db.query('DELETE FROM statenet_node');

        // Act
        await directory.register({ id: 'node-g', role: 'owner', group: 'magnetic', parent: 'relay-1' });
        await directory.register({ id: 'node-h', role: 'owner' });

        // Assert
        expect((await directory.nodes()).map((node) => [node.id, node.group, node.parent])).toEqual([
            ['node-g', 'magnetic', 'relay-1'],
            ['node-h', undefined, undefined]
        ]);
    });
    it('should take a node out at once with remove, and leave the others', async () => {
        // Arrange
        const directory = new PgDirectory(test.db);
        await directory.register({ id: 'relay-gone', role: 'relay', group: 'shop', parent: 'aggregate-1', endpoint: 'wss://relay-gone.example:4310' });
        await directory.register({ id: 'relay-kept', role: 'relay', parent: 'aggregate-1' });

        // Act
        await directory.remove('relay-gone');
        const ids = (await directory.nodes()).map((node) => node.id);

        // Assert
        expect(ids).toContain('relay-kept');
        expect(ids).not.toContain('relay-gone');
    });
});

describe('PgEpochStorage', () => {
    it('should keep a namespace with its log and applied ids, and refuse a save from an older epoch', async () => {
        // Arrange
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const address = `${WORKSPACE}/e1/app`;
        const stored = { state: { data: { b: 2, a: 1 } }, revision: 2, log: [{ id: 'x', path: '$.data.a', op: 'set' as const, value: 1, base: 0, revision: 1 }, { id: 'y', path: '$.data.b', op: 'set' as const, value: 2, base: 1, revision: 2 }], applied: [{ id: 'x', revision: 1 }, { id: 'y', revision: 2 }] };

        // Act
        await storage.save(address, stored, 2);
        const loaded = await storage.load(address);
        const late = storage.save(address, { ...stored, state: { data: { late: true } } }, 1);

        // Assert
        expect(JSON.stringify(loaded?.state)).toBe('{"data":{"b":2,"a":1}}');
        expect(loaded?.log.map((logged) => logged.id)).toEqual(['x', 'y']);
        expect(loaded?.applied).toEqual(stored.applied);
        await expect(late).rejects.toBeInstanceOf(FencedError);
        expect((await storage.load(address))?.state).toEqual({ data: { b: 2, a: 1 } });
    });

    it('should write nothing for a save at or below the revision that landed under its epoch, and write the next one', async () => {
        // Arrange: revision 3 landed under epoch 2; every save runs onSave in its transaction
        let ran = 0;
        const storage = new PgEpochStorage(test.db, () => WORKSPACE, 1000, { read: [], run: async () => void ran++ });
        const address = `${WORKSPACE}/e2/app`;
        const at = (revision: number, n: string) => ({ state: { data: { n } }, revision, log: [], applied: [] });
        await storage.save(address, at(3, 'three'), 2);

        // Act
        await storage.save(address, at(3, 'sent again'), 2);
        await storage.save(address, at(2, 'older'), 2);
        const kept = await storage.load(address);
        await storage.save(address, at(4, 'four'), 2);

        // Assert
        expect(kept).toMatchObject({ state: { data: { n: 'three' } }, revision: 3 });
        expect(await storage.load(address)).toMatchObject({ state: { data: { n: 'four' } }, revision: 4 });
        expect(ran).toBe(2);
    });

    it('should keep the serial and requests on the head, list the pending ones without values, and write a save that takes no revision', async () => {
        // Arrange: bob asks to change alice's namespace at revision 3
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const address = `${WORKSPACE}/apps/r1`;
        const request = (id: string, status: StoredRequest['status']): StoredRequest => ({ change: { id, path: '$.data.title', op: 'set', value: 'Suggested', base: 3 }, clientId: 'bob-tab', by: 'bob', chain: ['entry-1'], at: 1_000, until: 2_000, status });
        const at = (serial: number, requests: StoredRequest[]): StoredNamespace => ({ state: { data: { title: 'Mine' } }, revision: 3, log: [], applied: [], serial, requests });
        const listed = () => test.db.transaction(async (tx) => (await tx.query('SELECT * FROM pending_request WHERE address = $1 ORDER BY id', [address])).rows, { workspaceIds: [WORKSPACE] });
        await storage.save(address, at(3, []), 1);

        // Act
        await storage.save(address, at(4, [request('r-a', 'pending'), request('r-b', 'pending')]), 1);
        const asked = await storage.load(address);
        const pending = await listed();
        await storage.save(address, at(5, [request('r-a', 'withdrawn'), request('r-b', 'pending')]), 1);
        await storage.save(address, at(5, [request('r-a', 'pending'), request('r-b', 'pending')]), 1);
        const decided = await storage.load(address);
        const left = await listed();
        await storage.remove(address);

        // Assert
        expect(asked).toMatchObject({ revision: 3, serial: 4, requests: [{ change: { id: 'r-a', value: 'Suggested' }, status: 'pending' }, { status: 'pending' }] });
        expect(pending.map((row) => ({ id: row.id, owner: row.owner, subject: row.subject, until: row.until.getTime() }))).toEqual([
            { id: 'r-a', owner: WORKSPACE, subject: 'bob', until: 2_000 },
            { id: 'r-b', owner: WORKSPACE, subject: 'bob', until: 2_000 }
        ]);
        expect(Object.keys(pending[0] as object)).not.toContain('value');
        expect(decided?.serial).toBe(5);
        expect(decided?.requests?.map((kept) => kept.status)).toEqual(['withdrawn', 'pending']);
        expect(left.map((row) => row.id)).toEqual(['r-b']);
        expect(await listed()).toEqual([]);
    });

    it('should keep the undo history on the head, trimmed to the window', async () => {
        // Arrange
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const address = `${WORKSPACE}/instance/h1`;
        const entry = (n: number) => ({ change: { id: `h${n}`, path: '$.app.title', op: 'set' as const, value: n, base: 0, revision: n }, existed: true, before: n - 1 });
        const history = Array.from({ length: HISTORY_WINDOW + 5 }, (_, index) => entry(index + 1));

        // Act
        await storage.save(address, { state: { app: { title: HISTORY_WINDOW + 5 } }, revision: HISTORY_WINDOW + 5, log: [], applied: [], history }, 1);
        const loaded = await storage.load(address);

        // Assert
        expect(loaded?.history).toHaveLength(HISTORY_WINDOW);
        expect(loaded?.history?.[0]?.change.id).toBe('h6');
        expect(loaded?.history?.at(-1)).toEqual(entry(HISTORY_WINDOW + 5));
    });

    it('should save several namespaces in one transaction, write none of them when one is fenced, and skip one sent again', async () => {
        // Arrange: b moved on to epoch 2
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const [a, b] = [`${WORKSPACE}/component/a`, `${WORKSPACE}/component/b`];
        const at = (revision: number, n: string): StoredNamespace => ({ state: { data: { n } }, revision, log: [{ id: `${n}-${revision}`, path: '$.data.n', op: 'set', value: n, base: 0, revision }], applied: [] });
        await storage.save(b, at(1, 'b-old'), 2);

        // Act
        const fenced = storage.saveBatch([{ address: a, stored: at(1, 'a-one'), epoch: 1 }, { address: b, stored: at(2, 'b-two'), epoch: 1 }]);
        await expect(fenced).rejects.toBeInstanceOf(FencedError);
        const afterFence = [await storage.load(a), await storage.load(b)];
        await storage.saveBatch([{ address: b, stored: at(2, 'b-two'), epoch: 2 }, { address: a, stored: at(1, 'a-one'), epoch: 1 }]);
        await storage.saveBatch([{ address: a, stored: at(1, 'sent again'), epoch: 1 }, { address: b, stored: at(3, 'b-three'), epoch: 2 }]);

        // Assert
        expect(afterFence[0]).toBeUndefined();
        expect(afterFence[1]).toMatchObject({ state: { data: { n: 'b-old' } }, revision: 1 });
        expect(await storage.load(a)).toMatchObject({ state: { data: { n: 'a-one' } }, revision: 1 });
        expect(await storage.load(b)).toMatchObject({ state: { data: { n: 'b-three' } }, revision: 3 });
    });
});

describe('PgEpochStorage actors', () => {
    it('should keep the actor of each change in the log and on the rows it wrote, and hand the changes to onSave', async () => {
        // Arrange: a person wrote a record, an agent another, and the node's own logic a third key
        let saved: readonly unknown[] = [];
        const storage = new PgEpochStorage(test.db, () => WORKSPACE, 1000, { read: [], run: async (_tx, save) => void (saved = save.changes) });
        const address = `${WORKSPACE}/actors/app`;
        const stored: StoredNamespace = {
            state: { data: { a: 1, b: 2 }, count: 3 },
            revision: 3,
            log: [
                { id: 'x', path: '$.data.a', op: 'set', value: 1, base: 0, revision: 1, actor: '1000000007' },
                { id: 'y', path: '$.data', op: 'merge', value: { b: 2 }, base: 1, revision: 2, actor: 'agent-3' },
                { id: 'z', path: '$.count', op: 'set', value: 3, base: 2, revision: 3 }
            ],
            applied: []
        };
        const rows = () => test.db.transaction(async (tx) => (await tx.query<{ path: string; actor: string | null }>('SELECT path, actor FROM state_node WHERE address = $1 ORDER BY path', [address])).rows, { workspaceIds: [WORKSPACE] });

        // Act
        await storage.save(address, stored, 1);
        const loaded = await storage.load(address);

        // Assert
        expect(loaded?.log.map((logged) => logged.actor)).toEqual(['1000000007', 'agent-3', undefined]);
        expect(loaded?.log[2]).not.toHaveProperty('actor');
        expect(await rows()).toEqual([
            { path: 'count', actor: null },
            { path: 'data', actor: 'agent-3' },
            { path: 'data.a', actor: '1000000007' },
            { path: 'data.b', actor: 'agent-3' }
        ]);
        expect(saved).toEqual(stored.log);
    });
});

describe('two owner nodes on one database', () => {
    it('should hand a namespace from one app server to another with every write applied once, and fence the old one', async () => {
        // Arrange
        const ownership = new PgOwnershipStore(test.db);
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const address = `${WORKSPACE}/n1/app`;
        const nodes = new Map<string, OwnerNode>();
        const make = (id: string) => {
            const node = new OwnerNode({ id, ownership, storage, link: (other) => nodes.get(other), initial: () => ({ data: {} }), leaseMs: 60_000 });
            nodes.set(id, node);
            return node;
        };
        const a = make('server-a');
        const b = make('server-b');
        await a.write(address, change('$.data.start', 0));

        // Act
        const writes = [];
        for (let index = 0; index < 20; index++) {
            writes.push((index % 2 === 0 ? a : b).write(address, change(`$.data.k${index}`, index)));
            if (index === 8) writes.push(b.claim(address).then(() => undefined));
        }
        const outcomes = (await Promise.all(writes)).filter((outcome) => outcome !== undefined);
        await (await b.authorityOf(address))?.flush();
        const stored = await storage.load(address);

        // Assert
        expect(outcomes.filter((outcome) => outcome.result !== 'applied')).toEqual([]);
        expect(outcomes.map((outcome) => (outcome as { revision: number }).revision).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, index) => index + 2));
        expect(b.owned()).toEqual([address]);
        expect(Object.keys((stored?.state as { data: object }).data)).toHaveLength(21);
        expect((await ownership.get(address))?.epoch).toBe(2);
        await expect(storage.save(address, stored as never, 1)).rejects.toBeInstanceOf(FencedError);
    });

    it('should let two servers that both get the first write of a namespace agree on one owner, and apply both', async () => {
        // Arrange
        const ownership = new PgOwnershipStore(test.db);
        const storage = new PgEpochStorage(test.db, () => WORKSPACE);
        const address = `${WORKSPACE}/race/app`;
        const nodes = new Map<string, OwnerNode>();
        for (const id of ['first', 'second']) nodes.set(id, new OwnerNode({ id, ownership, storage, link: (other) => nodes.get(other), initial: () => ({ data: {} }), leaseMs: 60_000 }));

        // Act
        const outcomes = await Promise.all([...nodes.values()].map((node, index) => node.write(address, change(`$.data.from${index}`, index))));

        // Assert
        expect(outcomes.map((outcome) => outcome.result)).toEqual(['applied', 'applied']);
        expect([...nodes.values()].flatMap((node) => node.owned())).toEqual([address]);
    });
});
