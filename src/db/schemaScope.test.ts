import pg from 'pg';
import { databaseExclusive } from '../edge/storage/exclusive.js';
import { createDatabase } from './Database.js';
import { createTestDatabase } from '../testing/testDatabase.js';
import type { TestDatabase } from '../testing/testDatabase.js';
import { listenInSchema, schemaChannel } from './schemaScope.js';

let east: TestDatabase;
let west: TestDatabase;

beforeAll(async () => {
    east = await createTestDatabase();
    west = await createTestDatabase();
});

afterAll(async () => {
    await east.drop();
    await west.drop();
});

describe('locks and channels in a schema', () => {
    it("should let a schema take a lock key another schema holds, but make a second holder in one schema wait", async () => {
        // Arrange
        const [inEast, inWest] = [databaseExclusive(east.db), databaseExclusive(east.db)];
        const elsewhere = databaseExclusive(west.db);
        const order: string[] = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));

        // Act
        const first = inEast('seed-owners', async () => {
            order.push('east took it');
            await held;
            order.push('east let go');
        });
        await vi.waitFor(() => expect(order).toEqual(['east took it']));
        const second = inWest('seed-owners', async () => {
            order.push('east again took it');
        });
        await elsewhere('seed-owners', async () => {
            order.push('west took it');
        });
        release();
        await Promise.all([first, second]);

        // Assert
        expect(order).toEqual(['east took it', 'west took it', 'east let go', 'east again took it']);
    });

    it("should hold each lock on a connection outside the pool, so the holders' work still queries through it", async () => {
        // Arrange
        const one = createDatabase({ url: east.url, config: { ...east.config, max: 1 } });
        const exclusive = databaseExclusive(one);

        // Act
        const answers = await Promise.all(['a', 'b', 'c'].map((key) => exclusive(key, async () => (await one.query<{ key: string }>('SELECT $1::text AS key', [key])).rows[0]?.key)));
        await one.close();

        // Assert
        expect(answers).toEqual(['a', 'b', 'c']);
    });

    it('should tell a notice only to the listeners of its own schema', async () => {
        // Arrange
        const heard: Record<string, string[]> = { east: [], west: [] };
        const listeners = await Promise.all(
            [
                ['east', east],
                ['west', west]
            ].map(async ([name, test]) => {
                const client = new pg.Client({ connectionString: (test as TestDatabase).url, ...(test as TestDatabase).config });
                await client.connect();
                client.on('notification', (message) => heard[name as string]?.push(message.payload ?? ''));
                await listenInSchema(client, 'scope_test');
                return client;
            })
        );

        // Act
        await east.db.query(`SELECT pg_notify(${schemaChannel('$1')}, $2)`, ['scope_test', 'to east']);
        await vi.waitFor(() => expect(heard['east']).toEqual(['to east']));
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Assert
        expect(heard['west']).toEqual([]);
        await Promise.all(listeners.map((client) => client.end()));
    });
});
