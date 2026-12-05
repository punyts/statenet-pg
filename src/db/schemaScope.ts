import type { Queryable } from './Database.js';

/**
 * SQL for the advisory lock key of the text parameter `param` (such as `$1`), in the connection's schema. Advisory locks
 * and notification channels belong to the whole database, so without the schema two deployments (or two test files) on
 * one database would wait on each other's locks and hear each other's notices
 */
export const schemaLock = (param: string): string => `hashtextextended(current_schema() || ':' || ${param}, 0)`;

/** SQL for the notification channel named by the text parameter `param` (such as `$1`), in the connection's schema */
export const schemaChannel = (param: string): string => `${param} || '_' || current_schema()`;

/** Listens on the channel `base` of the connection's schema (`schemaChannel`), answering its name */
export async function listenInSchema(client: Queryable, base: string): Promise<string> {
    const schema = (await client.query<{ schema: string }>('SELECT current_schema() AS schema')).rows[0]?.schema ?? 'public';
    const channel = `${base}_${schema}`;
    await client.query(`LISTEN "${channel.replaceAll('"', '""')}"`);
    return channel;
}

/** Stops listening on a channel `listenInSchema` answered */
export async function unlistenInSchema(client: Queryable, channel: string): Promise<void> {
    await client.query(`UNLISTEN "${channel.replaceAll('"', '""')}"`);
}
