import { report } from '@punyts/core';
import type { Database } from '../../index.js';
import { ownConnection } from '../../db/Database.js';
import { schemaLock } from '../../db/schemaScope.js';
import { type Exclusive, msSince } from '@punyts/statenet/edge';





/**
 * One holder at a time per key across the servers of `db` in its schema: a session advisory lock (`schemaLock`) on a connection of its own
 * (`ownConnection`), outside the pool, closed afterwards, so the lock can never outlive the work and the work always has the pool. Callers of one key on this
 * server queue here before they take a connection: waiting in `pg_advisory_lock`, each would hold one, and enough of
 * them would leave the holder's own work none.
 */
export function databaseExclusive(db: Database): Exclusive {
    const queues = new Map<string, Promise<unknown>>();
    return (key, work) => {
        const asked = performance.now();
        const before = queues.get(key) ?? Promise.resolve();
        const run = before.then(async () => {
            const client = await ownConnection(db);
            let taken: number | undefined;
            try {
                await client.query(`SELECT pg_advisory_lock(${schemaLock('$1')})`, [`magnetic:${key}`]);
                taken = performance.now();
                report('statenet-pg.storage', 'Lock taken', { key, waitedMs: msSince(asked) });
                return await work();
            } finally {
                await client.end().catch(() => undefined);
                if (taken !== undefined) report('statenet-pg.storage', 'Lock released', { key, heldMs: msSince(taken) });
            }
        });
        const tail = run.catch(() => undefined);
        queues.set(key, tail);
        void tail.then(() => {
            if (queues.get(key) === tail) queues.delete(key);
        });
        return run;
    };
}
