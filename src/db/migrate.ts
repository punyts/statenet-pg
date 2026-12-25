import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { report } from '@punyts/core';
import type { Database } from './Database.js';
import { msSince } from './Database.js';
import { schemaLock } from './schemaScope.js';

/**
 * A folder of numbered migrations with one owner: `0001_people.sql`, `0002_orgs.sql`, ... A migration that rewrites stored
 * JSON in a way SQL cannot is a module, `0006_renames.mjs`, whose `up(client)` runs in the migration's transaction
 */
export interface MigrationSet {
    /** Names the set in `schema_migration`, such as `statenet-pg`, `stateui-pg` or `magnetic` */
    readonly owner: string;
    readonly dir: string;
}

export interface Migration {
    readonly owner: string;
    readonly version: number;
    readonly name: string;
    readonly path: string;
}

const FILE = /^(\d{4})_([a-z0-9_]+)\.(sql|mjs)$/;
/** The advisory lock every migrator of a schema takes (`schemaLock`), so two servers starting at once never migrate together */
const LOCK = 'statenet-pg.migrate';
const MIGRATE_CATEGORY = 'statenet-pg.migrate';

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS schema_migration (
    owner text NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner, version)
)`;

/** The migrations of a set, in version order. Two files with one version are an error */
export async function readMigrations(set: MigrationSet): Promise<Migration[]> {
    const found: Migration[] = [];
    for (const file of (await readdir(set.dir)).sort()) {
        const match = FILE.exec(file);
        if (match === null) continue;
        const version = Number(match[1]);
        if (found.some((migration) => migration.version === version)) throw new Error(`Two migrations of ${set.owner} have version ${version}`);
        found.push({ owner: set.owner, version, name: match[2] ?? '', path: join(set.dir, file) });
    }
    return found;
}

/** The migrations of the sets that the database has not applied yet, in the order they would run */
export async function pendingMigrations(db: Database, sets: readonly MigrationSet[]): Promise<Migration[]> {
    const exists = await db.query<{ found: boolean }>("SELECT to_regclass('schema_migration') IS NOT NULL AS found");
    const applied = new Set<string>();
    if (exists.rows[0]?.found === true) {
        for (const row of (await db.query<{ owner: string; version: number }>('SELECT owner, version FROM schema_migration')).rows) applied.add(`${row.owner}:${row.version}`);
    }
    const pending: Migration[] = [];
    for (const set of sets) for (const migration of await readMigrations(set)) if (!applied.has(`${migration.owner}:${migration.version}`)) pending.push(migration);
    return pending;
}

/**
 * Applies the pending migrations of each set, set by set in the order given and file by file in version order, each in
 * its own transaction with its `schema_migration` row. Returns what it applied
 */
export async function migrate(db: Database, sets: readonly MigrationSet[]): Promise<Migration[]> {
    const client = await db.pool.connect();
    try {
        const waited = performance.now();
        await client.query(`SELECT pg_advisory_lock(${schemaLock('$1')})`, [LOCK]);
        report(MIGRATE_CATEGORY, 'Migration lock taken', { owners: sets.map((set) => set.owner), ms: msSince(waited) });
        await client.query(CREATE_TABLE);
        const applied: Migration[] = [];
        const pending = await pendingMigrations(db, sets);
        report(MIGRATE_CATEGORY, 'Migrations pending', { pending: pending.length });
        for (const migration of pending) {
            const start = performance.now();
            try {
                await client.query('BEGIN');
                if (migration.path.endsWith('.mjs')) {
                    const module = (await import(pathToFileURL(migration.path).href)) as { up: (client: unknown) => Promise<void> };
                    await module.up(client);
                } else {
                    await client.query(await readFile(migration.path, 'utf8'));
                }
                await client.query('INSERT INTO schema_migration (owner, version, name) VALUES ($1, $2, $3)', [migration.owner, migration.version, migration.name]);
                await client.query('COMMIT');
            } catch (error) {
                await client.query('ROLLBACK').catch(() => undefined);
                report(MIGRATE_CATEGORY, 'Migration failed', { owner: migration.owner, version: migration.version, name: migration.name, ms: msSince(start) });
                throw new Error(`Migration ${migration.owner} ${migration.version} (${migration.name}) failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
            }
            report(MIGRATE_CATEGORY, 'Migration applied', { owner: migration.owner, version: migration.version, name: migration.name, ms: msSince(start) });
            applied.push(migration);
        }
        return applied;
    } finally {
        await client.query(`SELECT pg_advisory_unlock(${schemaLock('$1')})`, [LOCK]).catch(() => undefined);
        client.release();
    }
}

/** Refuses a database that is behind the given sets: a server never runs on a schema older than its code */
export async function assertMigrated(db: Database, sets: readonly MigrationSet[]): Promise<void> {
    const pending = await pendingMigrations(db, sets);
    if (pending.length > 0) {
        throw new Error(`The database is behind: ${pending.length} migration(s) to apply (${pending.map((migration) => `${migration.owner} ${migration.version}`).join(', ')}). Run \`magnetic migrate\` first`);
    }
}

/** The tables that hold people's state; one writer may change them (docs/design/statenet-network.md, S11) */
export const STATE_TABLES = ['state_node', 'state_change', 'namespace_head', 'pending_request', 'state_lookup'] as const;

/**
 * The quoted schema `role` is granted rights in, checked: the role exists, and row-level security holds it. For a library
 * whose own grants add to `grantAppRole` and `grantAggregateRole`
 */
export async function heldRole(db: Database, role: string): Promise<string> {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error(`A role name is lower-case letters, digits and _: ${role}`);
    const { rows } = await db.query<{ schema: string; exists: boolean; bypasses: boolean }>(
        'SELECT current_schema() AS schema, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1 AND (rolsuper OR rolbypassrls)) AS bypasses',
        [role]
    );
    const { schema, exists, bypasses } = rows[0] as { schema: string; exists: boolean; bypasses: boolean };
    if (!exists) throw new Error(`No role ${role}: create it first, with a password and without superuser or BYPASSRLS`);
    if (bypasses) throw new Error(`The role ${role} is a superuser or has BYPASSRLS, so row-level security would not hold it`);
    return `"${schema.replace(/"/g, '""')}"`;
}

/**
 * Lets `role` use the tables the migrations made in the current schema: read and write rows, use the sequences and
 * call the functions, and nothing more. A server connects as such a role, not as the owner, so it cannot change the
 * schema; and a role without superuser or `BYPASSRLS` is held by row-level security. With `readOnlyState` it only
 * reads the state tables, which an aggregate writes (`grantAggregateRole`). The role must exist (it has a password,
 * which stays out of the migrations). Safe to run again; run it after every `migrate`, for new tables
 */
export async function grantAppRole(db: Database, role: string, options: { readonly readOnlyState?: boolean } = {}): Promise<void> {
    const schema = await heldRole(db, role);
    await db.transaction(async (tx) => {
        await tx.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
        await tx.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
        await tx.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`);
        await tx.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${role}`);
        if (options.readOnlyState === true) for (const table of STATE_TABLES) await tx.query(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${schema}.${table} FROM ${role}`);
    });
}

/**
 * Lets `role`, an aggregate's (docs/design/statenet-network.md, S11), write people's state: every right on the state
 * tables, reading the directory, listing the relays linked to it in the directory (docs/design/statenet-relay-directory.md: restrictive policies let it insert,
 * change and delete only rows of `role = 'relay'`), and reading `reads` besides (the host's own tables it needs).
 * Nothing else. Safe to run again
 */
export async function grantAggregateRole(db: Database, role: string, reads: readonly string[] = []): Promise<void> {
    const schema = await heldRole(db, role);
    for (const table of reads) if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) throw new Error(`A table name is lower-case letters, digits and _: ${table}`);
    await db.transaction(async (tx) => {
        await tx.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
        for (const table of STATE_TABLES) await tx.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.${table} TO ${role}`);
        for (const table of ['statenet_node', ...reads]) await tx.query(`GRANT SELECT ON ${schema}.${table} TO ${role}`);
        await tx.query(`GRANT INSERT, UPDATE, DELETE ON ${schema}.statenet_node TO ${role}`);
        const relayRows = {
            insert: `WITH CHECK (role = 'relay')`,
            update: `USING (role = 'relay') WITH CHECK (role = 'relay')`,
            delete: `USING (role = 'relay')`
        };
        for (const [command, rule] of Object.entries(relayRows)) {
            const policy = `${role}_relays_${command}`;
            await tx.query(`DROP POLICY IF EXISTS ${policy} ON ${schema}.statenet_node`);
            await tx.query(`CREATE POLICY ${policy} ON ${schema}.statenet_node AS RESTRICTIVE FOR ${command.toUpperCase()} TO ${role} ${rule}`);
        }
    });
}
