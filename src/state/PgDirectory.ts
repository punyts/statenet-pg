import { FencedError, isResave } from '@punyts/state-sync/authority';
import type { RevisedChange } from '@punyts/state-sync';
import type { BatchSave, EpochStorage, GrantKey, Lease, OwnershipRecord, OwnershipStore, StoredNamespace } from '@punyts/state-sync/authority';
import type { DirectoryView } from '@punyts/statenet';
import type { DirectoryNode, NodeDirectory } from '@punyts/statenet/node';
import type { Database, Queryable } from '../db/Database.js';
import { PgStateStore } from './PgStateStore.js';
import { writeLookups } from './edgeRecords.js';
import type { JsonObject } from './PgStateStore.js';

/**
 * Ownership in `namespace_owner` (docs/design/statenet-relays.md, "One writer at a time"): every change of owner is
 * one compare-and-swap statement that raises the epoch, taken when nobody owns the namespace, when the owner's lease
 * ran out (by the database's clock), when the record names the claimant already (a namespace another server gave it
 * by name), or when the claimant names the current epoch (a handoff)
 */
export class PgOwnershipStore implements OwnershipStore {
    constructor(private readonly db: Database) {}

    async get(address: string): Promise<OwnershipRecord | undefined> {
        const row = (await this.db.query<{ address: string; node: string; epoch: string | number; lease_until: Date }>('SELECT address, node, epoch, lease_until FROM namespace_owner WHERE address = $1', [address])).rows[0];
        return row === undefined ? undefined : { address: row.address, node: row.node, epoch: Number(row.epoch), leaseUntil: row.lease_until.getTime() };
    }

    async take(address: string, node: string, leaseMs: number, fromEpoch?: number): Promise<OwnershipRecord | undefined> {
        const row = (
            await this.db.query<{ address: string; node: string; epoch: string | number; lease_until: Date }>(
                `INSERT INTO namespace_owner (address, node, epoch, lease_until) VALUES ($1, $2, 1, now() + make_interval(secs => $3::double precision / 1000))
                 ON CONFLICT (address) DO UPDATE SET node = EXCLUDED.node, epoch = namespace_owner.epoch + 1, lease_until = EXCLUDED.lease_until
                  WHERE namespace_owner.lease_until <= now() OR namespace_owner.node = EXCLUDED.node OR namespace_owner.epoch = $4
                 RETURNING address, node, epoch, lease_until`,
                [address, node, leaseMs, fromEpoch ?? -1]
            )
        ).rows[0];
        return row === undefined ? undefined : { address: row.address, node: row.node, epoch: Number(row.epoch), leaseUntil: row.lease_until.getTime() };
    }

    /** One statement for every lease the node holds */
    async renew(node: string, leases: readonly Lease[], leaseMs: number): Promise<string[]> {
        if (leases.length === 0) return [];
        const renewed = await this.db.query<{ address: string }>(
            `UPDATE namespace_owner o SET lease_until = now() + make_interval(secs => $4::double precision / 1000)
             FROM unnest($2::text[], $3::bigint[]) AS l(address, epoch)
             WHERE o.address = l.address AND o.epoch = l.epoch AND o.node = $1
             RETURNING o.address`,
            [node, leases.map((l) => l.address), leases.map((l) => l.epoch), leaseMs]
        );
        return renewed.rows.map((row) => row.address);
    }
}

/** The owner of the owner_key row that signs node certificates */
export const STATENET_AUTHORITY = 'statenet';

/** The owner an address is rooted at: its first segment */
const ownerOf = (address: string): string => address.split('/')[0] ?? address;

/** One save of a namespace, as `PgEpochStorage`'s `onSave` sees it */
export interface NamespaceSave {
    readonly workspaceId: string;
    readonly address: string;
    /** What is stored now under each key asked for; undefined for a key that holds no object */
    readonly before: Readonly<Record<string, JsonObject | undefined>>;
    readonly after: JsonObject;
    /** The revision the save brings the namespace to */
    readonly revision: number;
    /** The changes the save brings, oldest first, each with its `actor`: for a read model that keeps who changed what */
    readonly changes: readonly RevisedChange[];
}

/**
 * The nodes of the statenet in `statenet_node` (docs/design/statenet-relays.md, "The directory"): a node registers
 * when it starts and heartbeats every few seconds; `sweep` takes out the ones that missed their heartbeats. Their
 * namespaces are taken over by others once the leases run out. `view` also reads the owners' grant-signing keys from
 * `owner_key`, a table of the statenet migrations
 */
export class PgDirectory implements NodeDirectory {
    constructor(private readonly db: Database) {}

    async register(node: DirectoryNode): Promise<void> {
        await this.db.query(
            `INSERT INTO statenet_node (id, role, region, endpoint, public_key, parent, capacity, protocol, group_name) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, region = EXCLUDED.region, endpoint = EXCLUDED.endpoint, public_key = EXCLUDED.public_key, parent = EXCLUDED.parent,
                 capacity = EXCLUDED.capacity, protocol = EXCLUDED.protocol, group_name = EXCLUDED.group_name, started_at = now(), heartbeat_at = now()`,
            [node.id, node.role, node.region ?? '', node.endpoint ?? '', node.publicKey ?? '', node.parent ?? null, node.capacity ?? 0, node.protocol ?? 1, node.group ?? '']
        );
    }

    /** False when the node is no longer in the directory (it was swept out): it must register again */
    async heartbeat(nodeId: string): Promise<boolean> {
        return ((await this.db.query('UPDATE statenet_node SET heartbeat_at = now() WHERE id = $1', [nodeId])).rowCount ?? 0) === 1;
    }

    /** Takes a node out of the directory at once (a relay whose link to the aggregate closed) */
    async remove(nodeId: string): Promise<void> {
        await this.db.query('DELETE FROM statenet_node WHERE id = $1', [nodeId]);
    }

    /** Takes out the nodes whose last heartbeat is older than `staleMs`; answers their ids */
    async sweep(staleMs: number): Promise<string[]> {
        return (await this.db.query<{ id: string }>('DELETE FROM statenet_node WHERE heartbeat_at < now() - make_interval(secs => $1::double precision / 1000) RETURNING id', [staleMs])).rows.map((row) => row.id);
    }

    async nodes(): Promise<DirectoryNode[]> {
        const rows = (await this.db.query<{ id: string; role: DirectoryNode['role']; region: string; endpoint: string; public_key: string; parent: string | null; capacity: number; protocol: number; group_name: string }>('SELECT id, role, region, endpoint, public_key, parent, capacity, protocol, group_name FROM statenet_node ORDER BY id')).rows;
        return rows.map((row) => ({ id: row.id, role: row.role, region: row.region, endpoint: row.endpoint, publicKey: row.public_key, ...(row.parent !== null && { parent: row.parent }), capacity: row.capacity, protocol: row.protocol, ...(row.group_name !== '' && { group: row.group_name }) }));
    }

    /** Every node, and every owner's grant-signing key but the statenet authority's own */
    async view(): Promise<DirectoryView> {
        const nodes = await this.nodes();
        const keyRows = (await this.db.query<{ kid: string; owner_id: string; public_key: string; retired_at: Date | null }>('SELECT kid, owner_id, public_key, retired_at FROM owner_key WHERE owner_id <> $1', [STATENET_AUTHORITY])).rows;
        const keys: Record<string, GrantKey> = {};
        for (const row of keyRows) keys[row.kid] = { ownerId: row.owner_id, publicKey: row.public_key, ...(row.retired_at !== null && { retiredAt: row.retired_at.getTime() }) };
        return {
            nodes: nodes.map((node) => ({
                id: node.id,
                role: node.role,
                region: node.region ?? '',
                endpoint: node.endpoint ?? '',
                ...(node.publicKey === undefined || node.publicKey === '' ? {} : { publicKey: node.publicKey }),
                ...(node.group === undefined ? {} : { group: node.group }),
                ...(node.parent === undefined ? {} : { parent: node.parent })
            })),
            owners: {},
            keys
        };
    }

    /** Ends the leases of what a stopping node ordered, so the others take its namespaces at once, and takes it out */
    async release(nodeId: string): Promise<void> {
        try {
            await this.db.query('UPDATE namespace_owner SET lease_until = now() WHERE node = $1', [nodeId]);
        } finally {
            await this.db.query('DELETE FROM statenet_node WHERE id = $1', [nodeId]);
        }
    }
}

/**
 * Who made the newest of a save's changes that wrote a row: one at the row's path, below it, or above it (a change of
 * an ancestor rewrites it, a merge only when it has the row's key). Row paths are state paths without `$.`
 */
const actorOfRow = (changes: readonly RevisedChange[], row: string): string | undefined => {
    for (let index = changes.length - 1; index >= 0; index--) {
        const change = changes[index] as RevisedChange;
        const path = change.path === '$' ? '' : change.path.slice(2);
        if (path === row || path.startsWith(`${row}.`)) return change.actor;
        // above the row: it rewrote the row, but for a merge that left the row's key out
        const below = path === '' ? row : row.startsWith(`${path}.`) ? row.slice(path.length + 1) : undefined;
        if (below !== undefined && (change.op !== 'merge' || Object.hasOwn((change.value ?? {}) as object, below.split('.')[0] as string))) return change.actor;
    }
    return undefined;
};

/**
 * A namespace an owner node holds, in `state_node`, `state_change` and `namespace_head`, refusing saves from an older
 * epoch (docs/design/statenet-relays.md, "Epochs fence old owners"): its state row by row, the authority's log in
 * `state_change`, and its revision, serial, epoch, applied change ids, requests and undo history on its head (the
 * history trimmed to `HISTORY_WINDOW`: compacting is trimming, docs/design/instance-layers-and-history.md). A save that landed
 * already under the head's epoch (`isResave`: by revision, then serial) writes nothing. The pending requests are listed
 * without values in `pending_request` (docs/design/statenet-requests.md), under the owner the address starts with.
 * `workspaceOf` names the workspace a namespace's rows belong to, for row-level security
 */
/** The most changes kept to undo for a namespace: an instance's window. A longer history saved here is trimmed to it */
export const HISTORY_WINDOW = 100;

export class PgEpochStorage implements EpochStorage {
    private readonly store = new PgStateStore();

    constructor(
        /** The database, or anything that runs work in a transaction (one already open, for a write that is part of it) */
        private readonly db: Pick<Database, 'transaction'>,
        /** May read it (the aggregate finds it in the database at each call) */
        private readonly workspaceOf: (address: string) => string | Promise<string>,
        private readonly logLength = 1000,
        /**
         * Called in the transaction of every save, before the rows change, with what is stored under `read` (top-level
         * keys) and the state about to be: for what must be queued with the save, such as the embeddings of records
         */
        private readonly onSave?: { readonly read: readonly string[]; readonly run: (tx: Queryable, save: NamespaceSave) => Promise<void> }
    ) {}

    /** Removes a namespace whole: its rows, its log and its head. With `epoch`, refused under one older than its newest */
    async remove(address: string, epoch?: number): Promise<void> {
        await this.db.transaction(
            async (tx) => {
                const current = Number((await tx.query<{ epoch: string | number }>('SELECT epoch FROM namespace_head WHERE address = $1 FOR UPDATE', [address])).rows[0]?.epoch ?? 0);
                if (epoch !== undefined && epoch < current) throw new FencedError(address, epoch, current);
                await this.store.remove(tx, address);
                await tx.query('DELETE FROM pending_request WHERE address = $1', [address]);
                await tx.query('DELETE FROM state_lookup WHERE address = $1', [address]);
            },
            { workspaceIds: [await this.workspaceOf(address)] }
        );
    }

    /** The addresses saved under a prefix, in order: a seed is exported from them, and an owner that holds anything found */
    async addresses(prefix: string): Promise<string[]> {
        const like = `${prefix.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
        return this.db.transaction(
            async (tx) => (await tx.query<{ address: string }>("SELECT address FROM namespace_head WHERE address LIKE $1 ORDER BY address COLLATE \"C\"", [like])).rows.map((row) => row.address),
            { workspaceIds: [await this.workspaceOf(prefix)] }
        );
    }

    /**
     * Runs `read` over one snapshot of the namespaces under a prefix: one `REPEATABLE READ` transaction that every
     * `addresses` and `load` of the storage it is given runs in, so a seed export never mixes namespaces from before and
     * after a batch. The prefix names one owner, whose namespaces are all of one workspace
     */
    async snapshot<T>(prefix: string, read: (storage: PgEpochStorage) => Promise<T>): Promise<T> {
        return this.db.transaction(
            (tx) => {
                const inTransaction: Pick<Database, 'transaction'> = { transaction: (work) => work(tx) };
                return read(new PgEpochStorage(inTransaction, this.workspaceOf, this.logLength));
            },
            { workspaceIds: [await this.workspaceOf(prefix)], isolation: 'repeatable read' }
        );
    }

    async load(address: string): Promise<StoredNamespace | undefined> {
        const workspaceId = await this.workspaceOf(address);
        return this.db.transaction(
            async (tx) => {
                const head = (
                    await tx.query<{ revision: string | number; serial: string | number | null; applied: StoredNamespace['applied']; requests: NonNullable<StoredNamespace['requests']>; history: NonNullable<StoredNamespace['history']> }>(
                        'SELECT revision, serial, applied, requests, history FROM namespace_head WHERE address = $1',
                        [address]
                    )
                ).rows[0];
                if (head === undefined) return undefined;
                const read = await this.store.read(tx, address);
                const log = (
                    await tx.query<{ revision: string | number; id: string; path: string; op: RevisedChange['op']; value: RevisedChange['value'] | null; actor: string | null }>(
                        'SELECT revision, id, path, op, value, actor FROM state_change WHERE address = $1 AND seq = 0 ORDER BY revision DESC LIMIT $2',
                        [address, this.logLength]
                    )
                ).rows
                    .reverse()
                    .map((row) => ({ id: row.id, path: row.path, op: row.op, base: 0, revision: Number(row.revision), ...(row.op === 'delete' ? {} : { value: row.value as RevisedChange['value'] }), ...(row.actor === null ? {} : { actor: row.actor }) }) as RevisedChange);
                return {
                    state: (read.value ?? {}) as StoredNamespace['state'],
                    revision: Number(head.revision),
                    log,
                    applied: head.applied,
                    ...(head.serial === null ? {} : { serial: Number(head.serial) }),
                    ...(head.requests.length === 0 ? {} : { requests: head.requests }),
                    ...(head.history.length === 0 ? {} : { history: head.history })
                };
            },
            { workspaceIds: [workspaceId] }
        );
    }

    async save(address: string, stored: StoredNamespace, epoch: number): Promise<void> {
        const workspaceId = await this.workspaceOf(address);
        await this.db.transaction((tx) => this.saveIn(tx, address, workspaceId, stored, epoch), { workspaceIds: [workspaceId] });
    }

    /**
     * Saves several namespaces of one owner in one transaction (a write token's batch): each fenced by its epoch and
     * skipped when it is a save sent again, as `save` does. A fenced one rolls back the whole batch, so it lands whole or
     * not at all. Heads are locked in address order, so two batches never wait on each other
     */
    async saveBatch(saves: readonly BatchSave[]): Promise<void> {
        const sorted = [...saves].sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
        const workspaces = await Promise.all(sorted.map((save) => this.workspaceOf(save.address)));
        await this.db.transaction(
            async (tx) => {
                for (const [index, save] of sorted.entries()) await this.saveIn(tx, save.address, workspaces[index] as string, save.stored, save.epoch);
            },
            { workspaceIds: [...new Set(workspaces)] }
        );
    }

    /** One namespace's save, in a transaction that is open */
    private async saveIn(tx: Queryable, address: string, workspaceId: string, stored: StoredNamespace, epoch: number): Promise<void> {
        await tx.query('INSERT INTO namespace_head (address, workspace_id) VALUES ($1, $2) ON CONFLICT (address) DO NOTHING', [address, workspaceId]);
        const head = (await tx.query<{ revision: string | number; serial: string | number | null; epoch: string | number }>('SELECT revision, serial, epoch FROM namespace_head WHERE address = $1 FOR UPDATE', [address])).rows[0];
        const current = Number(head?.epoch ?? 0);
        if (epoch < current) throw new FencedError(address, epoch, current);
        const from = Number(head?.revision ?? 0);
        const landed = { revision: from, ...(head?.serial === null || head?.serial === undefined ? {} : { serial: Number(head.serial) }) };
        // a save sent again (after an aggregate restarted, or over another relay) is what landed: nothing to write
        if (epoch === current && (from > 0 || landed.serial !== undefined) && isResave(stored, landed)) return;
        const fresh = stored.log.filter((logged) => logged.revision > from);
        if (this.onSave !== undefined) {
            const before: Record<string, JsonObject | undefined> = {};
            for (const key of this.onSave.read) before[key] = (await this.store.read(tx, address, key)).value;
            await this.onSave.run(tx, { workspaceId, address, before, after: stored.state as JsonObject, revision: stored.revision, changes: fresh });
        }
        await this.store.write(tx, { workspaceId, address }, '', stored.state as JsonObject, { revision: stored.revision, log: false, epoch, actor: (path) => actorOfRow(fresh, path) });
        // an owner's edge records keep their lookups in the save that changes them (docs/design/edge-state.md)
        await writeLookups(tx, address, stored.state as JsonObject);
        // the authority's own changes are the log, for catch-up and audit (seq 0; the store's row log uses 1 and up)
        for (const change of fresh) {
            await tx.query('INSERT INTO state_change (workspace_id, address, revision, seq, epoch, id, path, op, value, actor) VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING', [
                workspaceId,
                address,
                change.revision,
                epoch,
                change.id,
                change.path,
                change.op,
                change.value === undefined ? null : JSON.stringify(change.value),
                change.actor ?? null
            ]);
        }
        const requests = stored.requests ?? [];
        const history = (stored.history ?? []).slice(-HISTORY_WINDOW);
        await tx.query('UPDATE namespace_head SET revision = $2, durable_revision = $2, epoch = $3, applied = $4, serial = $5, requests = $6, history = $7, updated_at = now() WHERE address = $1', [
            address,
            stored.revision,
            epoch,
            JSON.stringify(stored.applied),
            stored.serial ?? null,
            JSON.stringify(requests),
            JSON.stringify(history)
        ]);
        // the index of pending requests, without values: what waits, for whom, from whom and until when
        const pending = requests.filter((request) => request.status === 'pending');
        await tx.query('DELETE FROM pending_request WHERE address = $1 AND NOT (id = ANY ($2::text[]))', [address, pending.map((request) => request.change.id)]);
        for (const request of pending) {
            await tx.query(
                `INSERT INTO pending_request (address, id, workspace_id, owner, subject, at, until) VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000), to_timestamp($7::double precision / 1000))
                 ON CONFLICT (address, id) DO UPDATE SET until = EXCLUDED.until`,
                [address, request.change.id, workspaceId, ownerOf(address), request.by, request.at, request.until]
            );
        }
    }
}
