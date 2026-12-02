import { randomUUID } from 'node:crypto';
import { generateGrantKey } from '@punyts/state-sync/authority';
import type { KeyPair } from '@punyts/statenet';
import type { SecretBox } from '@punyts/statenet/edge';
import type { AuthorityKeys, NamespaceWorkspaces, OwnerRow, OwnerStore } from '@punyts/statenet/node';
import type { Database, Queryable } from '../db/Database.js';
import { databaseExclusive } from '../edge/storage/exclusive.js';
import type { Exclusive } from '../edge/storage/exclusive.js';
import { PgEpochStorage, STATENET_AUTHORITY } from './PgDirectory.js';
import type { NamespaceSave } from './PgDirectory.js';

/** The lock that making the authority's key is under */
const AUTHORITY_LOCK = 'statenet-authority';

/**
 * The statenet authority's key pair as an `owner_key` row of `statenet` (`STATENET_AUTHORITY`), sealed with the
 * server's key. Processes that start at once on an empty database agree on one: the look and the insert run under an
 * advisory lock of the database, so only the first to hold it finds no key and makes one, and the others read that one
 */
export class PgAuthorityKeys implements AuthorityKeys {
    /** One maker of the authority's key at a time, across every process on the database */
    private readonly exclusive: Exclusive;

    constructor(
        private readonly db: Database,
        private readonly box: SecretBox
    ) {
        this.exclusive = databaseExclusive(db);
    }

    async keys(): Promise<KeyPair> {
        const found = await this.oldest();
        if (found !== undefined) return found;
        return this.exclusive(AUTHORITY_LOCK, async () => {
            const madeMeanwhile = await this.oldest();
            if (madeMeanwhile !== undefined) return madeMeanwhile;
            const pair = generateGrantKey();
            await this.db.query('INSERT INTO owner_key (kid, owner_id, public_key, private_key) VALUES ($1, $2, $3, $4)', [randomUUID(), STATENET_AUTHORITY, pair.publicKey, this.box.seal(pair.privateKey)]);
            return pair;
        });
    }

    private async oldest(): Promise<KeyPair | undefined> {
        const row = (await this.db.query<{ public_key: string; private_key: string }>('SELECT public_key, private_key FROM owner_key WHERE owner_id = $1 AND retired_at IS NULL ORDER BY created_at, kid LIMIT 1', [STATENET_AUTHORITY])).rows[0];
        return row === undefined ? undefined : { publicKey: row.public_key, privateKey: this.box.open(row.private_key) };
    }
}

const OWNER_COLUMNS = 'SELECT number::text AS number, kind, id::text AS id, workspace_id::text AS workspace_id FROM statenet_owner';

type OwnerRecord = { number: string; kind: OwnerRow['kind']; id: string; workspace_id: string | null };

const toOwner = (row: OwnerRecord): OwnerRow => ({ number: row.number, kind: row.kind, id: row.id, ...(row.workspace_id === null ? {} : { workspaceId: row.workspace_id }) });

/** The owners' numbers from the `statenet_owner` view: people, orgs and system owners from one sequence */
export class PgOwnerStore implements OwnerStore {
    constructor(private readonly db: Queryable) {}

    async all(): Promise<OwnerRow[]> {
        return (await this.db.query<OwnerRecord>(OWNER_COLUMNS)).rows.map(toOwner);
    }

    async byIds(ids: readonly string[]): Promise<OwnerRow[]> {
        return (await this.db.query<OwnerRecord>(`${OWNER_COLUMNS} WHERE id::text = ANY($1::text[]) OR workspace_id::text = ANY($1::text[])`, [ids])).rows.map(toOwner);
    }

    async byNumber(number: string): Promise<OwnerRow[]> {
        return (await this.db.query<OwnerRecord>(`${OWNER_COLUMNS} WHERE number = $1::bigint`, [number])).rows.map(toOwner);
    }
}

/** The workspace an address is in, as recorded in `statenet_namespace`; read fresh, for the aggregate */
async function recordedWorkspace(db: Queryable, address: string): Promise<string | undefined> {
    return (await db.query<{ workspace_id: string }>('SELECT workspace_id::text AS workspace_id FROM statenet_namespace WHERE address = $1', [address])).rows[0]?.workspace_id;
}

/**
 * Which workspace each statenet address is in, in `statenet_namespace`. A node keeps what it recorded or read, so it
 * writes each once
 */
export class PgNamespaceWorkspaces implements NamespaceWorkspaces {
    private readonly known = new Map<string, string>();

    constructor(private readonly db: Database) {}

    async record(address: string, workspaceId: string): Promise<void> {
        if (this.known.get(address) === workspaceId) return;
        await this.db.query('INSERT INTO statenet_namespace (address, workspace_id) VALUES ($1, $2) ON CONFLICT (address) DO NOTHING', [address, workspaceId]);
        this.known.set(address, workspaceId);
    }

    async place(address: string, workspaceId: string): Promise<void> {
        await this.db.query(
            'INSERT INTO statenet_namespace (address, workspace_id) VALUES ($1, $2) ON CONFLICT (address) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, updated_at = now() WHERE statenet_namespace.workspace_id <> EXCLUDED.workspace_id',
            [address, workspaceId]
        );
        this.known.set(address, workspaceId);
    }

    async of(address: string): Promise<string | undefined> {
        const known = this.known.get(address);
        if (known !== undefined) return known;
        const found = await recordedWorkspace(this.db, address);
        if (found !== undefined) this.known.set(address, found);
        return found;
    }

    async epochOf(address: string, workspaceId: string): Promise<number> {
        return this.db.transaction(async (tx) => Number((await tx.query<{ epoch: string | number }>('SELECT epoch FROM namespace_head WHERE address = $1', [address])).rows[0]?.epoch ?? 0), { workspaceIds: [workspaceId] });
    }
}

/**
 * The aggregate's storage (docs/design/statenet-network.md, S11a and S11): the stored namespaces, each in the workspace
 * `statenet_namespace` names at the time of the call. `onSave` runs in each save's transaction (a consumer's read
 * models and queues)
 */
export function aggregateStorage(db: Database, onSave?: { readonly read: readonly string[]; readonly run: (tx: Queryable, save: NamespaceSave) => Promise<void> }): PgEpochStorage {
    return new PgEpochStorage(
        db,
        async (address) => {
            const workspaceId = await recordedWorkspace(db, address);
            if (workspaceId === undefined) throw new Error(`No workspace is recorded for ${address}`);
            return workspaceId;
        },
        1000,
        onSave
    );
}
