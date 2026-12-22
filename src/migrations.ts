import { fileURLToPath } from 'node:url';
import type { MigrationSet } from './db/migrate.js';

/** The statenet's tables: state by address, the directory, namespace owners and pending requests. They run first */
export const STATENET_PG_MIGRATIONS: MigrationSet = { owner: 'statenet-pg', dir: fileURLToPath(new URL('../migrations', import.meta.url)) };

