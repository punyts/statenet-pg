import { fileURLToPath } from 'node:url';
import type { MigrationSet } from './db/migrate.js';

/** The statenet's tables: state by address, the directory, namespace owners and pending requests. They run first */
export const STATENET_PG_MIGRATIONS: MigrationSet = { owner: 'statenet-pg', dir: fileURLToPath(new URL('../migrations', import.meta.url)) };

/**
 * The browser edge's tables (@punyts/statenet/edge, stored by @punyts/statenet-pg/edge): people, sessions, orgs and their
 * sign-in, permissions, owner keys and numbers, spend, chats, payments, connections and the audit log. They run after
 * STATENET_PG_MIGRATIONS
 */
export const STATENET_EDGE_MIGRATIONS: MigrationSet = { owner: 'statenet-edge', dir: fileURLToPath(new URL('../edge-migrations', import.meta.url)) };
