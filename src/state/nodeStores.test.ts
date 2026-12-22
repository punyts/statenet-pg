import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecretBox } from '@punyts/statenet/edge';
import { edgeTestDatabase } from '../edge/testing.js';
import type { TestDatabase } from '../testing/index.js';
import { PgDirectory, STATENET_AUTHORITY } from './PgDirectory.js';
import { PgAuthorityKeys, PgNamespaceWorkspaces, PgOwnerStore } from './nodeStores.js';

const SECRET = 'statenet-authority-test-secret-key-0123456789';
const WORKSPACE_A = 'c0000000-0000-4000-8000-0000000000a1';
const WORKSPACE_B = 'c0000000-0000-4000-8000-0000000000b2';
let test: TestDatabase;

beforeAll(async () => {
    test = await edgeTestDatabase();
}, 60_000);

afterAll(async () => {
    await test.drop();
});

describe('PgAuthorityKeys', () => {
    it('should make one key when several processes ask at once on an empty database, and give each of them that key', async () => {
        // Arrange: each store queues and locks on its own, as each server and relay-certificate does
        const stores = [1, 2, 3, 4].map(() => new PgAuthorityKeys(test.db, new SecretBox(SECRET)));

        // Act
        const pairs = await Promise.all(stores.map((store) => store.keys()));
        const rows = (await test.db.query<{ public_key: string }>('SELECT public_key FROM owner_key WHERE owner_id = $1', [STATENET_AUTHORITY])).rows;
        const later = await new PgAuthorityKeys(test.db, new SecretBox(SECRET)).keys();

        // Assert
        expect(rows).toHaveLength(1);
        expect(new Set(pairs.map((pair) => pair.publicKey))).toEqual(new Set([rows[0]?.public_key]));
        expect(new Set(pairs.map((pair) => pair.privateKey)).size).toBe(1);
        expect(later).toEqual(pairs[0]);
    }, 60_000);
});

describe('PgDirectory view and release', () => {
    it("should list the owners' grant keys without the authority's, and free a released node's leases", async () => {
        // Arrange
        const directory = new PgDirectory(test.db);
        await new PgAuthorityKeys(test.db, new SecretBox(SECRET)).keys();
        await test.db.query("INSERT INTO owner_key (kid, owner_id, public_key, private_key) VALUES ('kid-1', 'owner-1', 'public-1', 'sealed')");
        await directory.register({ id: 'node-r', role: 'owner', endpoint: 'ws://node-r:4310', publicKey: 'node-key' });
        await test.db.query("INSERT INTO namespace_owner (address, node, epoch, lease_until) VALUES ('1/apps/a', 'node-r', 1, now() + interval '1 hour')");

        // Act
        const view = await directory.view();
        await directory.release('node-r');
        const lease = (await test.db.query<{ free: boolean }>("SELECT lease_until <= now() AS free FROM namespace_owner WHERE address = '1/apps/a'")).rows[0];

        // Assert
        expect(Object.keys(view.keys)).toEqual(['kid-1']);
        expect(view.nodes).toEqual([{ id: 'node-r', role: 'owner', region: '', endpoint: 'ws://node-r:4310', publicKey: 'node-key' }]);
        expect(lease?.free).toBe(true);
        expect(await directory.nodes()).toEqual([]);
    });
});

describe('PgNamespaceWorkspaces', () => {
    it('should keep the first workspace recorded for an address, and move it only by place', async () => {
        // Arrange
        const namespaces = new PgNamespaceWorkspaces(test.db);
        await namespaces.record('2/apps/notes', WORKSPACE_A);

        // Act
        await new PgNamespaceWorkspaces(test.db).record('2/apps/notes', WORKSPACE_B);
        const kept = await new PgNamespaceWorkspaces(test.db).of('2/apps/notes');
        await namespaces.place('2/apps/notes', WORKSPACE_B);
        const moved = await new PgNamespaceWorkspaces(test.db).of('2/apps/notes');

        // Assert
        expect(kept).toBe(WORKSPACE_A);
        expect(moved).toBe(WORKSPACE_B);
        expect(await namespaces.of('2/apps/none')).toBeUndefined();
        expect(await namespaces.epochOf('2/apps/notes', WORKSPACE_B)).toBe(0);
    });
});

describe('PgOwnerStore', () => {
    it('should read a person by id and by number', async () => {
        // Arrange
        const id = 'c0000000-0000-4000-8000-00000000c0de';
        await test.db.query("INSERT INTO statenet_owner (number, kind, id, workspace_id) VALUES (nextval('statenet_owner_number'), 'user', $1, $1)", [id]);
        const store = new PgOwnerStore(test.db);

        // Act
        const byId = await store.byIds([id]);
        const byNumber = await store.byNumber(byId[0]?.number ?? '0');

        // Assert
        expect(byId).toHaveLength(1);
        expect(byId[0]?.kind).toBe('user');
        expect(byNumber.map((owner) => owner.id)).toEqual([id]);
    });
});
