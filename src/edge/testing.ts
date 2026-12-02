import { STATENET_EDGE_MIGRATIONS, STATENET_PG_MIGRATIONS } from '../migrations.js';
import { createTestDatabase } from '../testing/index.js';
import type { TestDatabase } from '../testing/index.js';

/** A schema of its own in the test database with the statenet's and the browser edge's tables, dropped by `drop` */
export function edgeTestDatabase(): Promise<TestDatabase> {
    return createTestDatabase([STATENET_PG_MIGRATIONS, STATENET_EDGE_MIGRATIONS]);
}
