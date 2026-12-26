import { report } from '@punyts/core';
import type { Change } from '@punyts/state-sync';
import type { Access, OwnerNode, WriteOutcome } from '@punyts/state-sync/authority';
import type pg from 'pg';
import type { Database } from '../index.js';
import { ownConnection } from '../db/Database.js';
import { listenInSchema, schemaChannel, unlistenInSchema } from '../db/schemaScope.js';

/** The channel a server without a mesh asks another in the same database schema to let a namespace go (`pg_notify`, `schemaChannel`) */
export const CLAIM_CHANNEL = 'statenet_claim';

/** The category of the claims' reports: a namespace asked for, let go, or still held when the wait ran out */
export const CLAIMS_CATEGORY = 'statenet.claims';

/** How long an owner node's lease lasts unless it says otherwise (`OwnerNodeOptions.leaseMs`) */
export const LEASE_MS = 10_000;
/** How much longer than one lease a claim waits: a holder that stopped answering is past its lease by then */
const MARGIN_MS = 5_000;
/** How long a server that let a namespace go leaves it to the asker: the lease it writes in the asker's name */
export const YIELD_MS = 2_000;
const RETRY_MS = 50;
/** How often a waiting claim asks again: the holder may have taken the namespace back meanwhile */
const ASK_EVERY_MS = 250;
/** How long the listener waits before it connects again after its connection failed */
const RECONNECT_MS = 1_000;

type Node = Pick<OwnerNode, 'id' | 'claim' | 'authorityOf' | 'write' | 'handoff'>;

/** A request to let a namespace go: the holder (`n`), the namespace (`a`) and the asking node (`by`) */
interface ClaimNotice {
    readonly n: string;
    readonly a: string;
    readonly by: string;
}

/**
 * Servers on one database without a mesh, each with an owner node of its own (ownership in `namespace_owner`): a node
 * that finds a namespace held by another asks it, through the database, to let it go, and waits for it. The holder
 * saves what it ordered, stops its authority, and writes the lease in the asker's name for `YIELD_MS`, under the epoch
 * it held, so the asker takes it over the stored state and the holder cannot take it back meanwhile. A namespace a
 * device holds a write token of stays where it is
 */
export interface LocalClaims {
    /** The node, its claims and writes waiting for a namespace another server lets go */
    readonly node: Pick<OwnerNode, 'claim' | 'authorityOf' | 'write'>;
    close(): Promise<void>;
}

export interface LocalClaimsOptions {
    /** The node's lease; the wait is a lease plus a margin, so a holder that stopped answering lapses within it */
    readonly leaseMs?: number;
    /** How long a claim waits; at least the lease plus a margin by default */
    readonly waitMs?: number;
    /** How long a holder leaves a namespace it let go to the asker */
    readonly yieldMs?: number;
}

export async function localClaims(db: Database, node: Node, options: LocalClaimsOptions = {}): Promise<LocalClaims> {
    const waitMs = options.waitMs ?? (options.leaseMs ?? LEASE_MS) + MARGIN_MS;
    const yieldMs = options.yieldMs ?? YIELD_MS;
    let closed = false;

    /** Asks the server holding `address` to let it go to this one */
    const ask = async (address: string): Promise<void> => {
        const holder = (await db.query<{ node: string }>('SELECT node FROM namespace_owner WHERE address = $1 AND lease_until > now()', [address])).rows[0]?.node;
        if (holder === undefined || holder === node.id) return;
        const notice: ClaimNotice = { n: holder, a: address, by: node.id };
        await db.query(`SELECT pg_notify(${schemaChannel('$1')}, $2)`, [CLAIM_CHANNEL, JSON.stringify(notice)]);
    };
    const patient = patientNode(node, { waitMs, ask, closed: () => closed });

    /** Lets a namespace go to the node that asked for it, which alone may take it for `yieldMs` */
    const letGo = async (address: string, asker: string): Promise<void> => {
        const handoff = await node.handoff(address, asker);
        if (handoff === undefined) return;
        await db.query(
            'UPDATE namespace_owner SET node = $3, lease_until = now() + make_interval(secs => $5::double precision / 1000) WHERE address = $1 AND node = $2 AND epoch = $4',
            [address, node.id, asker, handoff.epoch, yieldMs]
        );
        report(CLAIMS_CATEGORY, 'Namespace let go', { node: node.id, revision: handoff.revision, queued: handoff.queued.length });
        // writes that arrived while it was saved wait, like this server's own, until the asker has it
        for (const { change, access, done } of handoff.queued) void patient.write(address, change, node.id, access).then(done);
    };
    const onNotice = (message: { channel: string; payload?: string }): void => {
        if (message.channel !== channel || message.payload === undefined) return;
        try {
            const asked = JSON.parse(message.payload) as Partial<ClaimNotice>;
            if (asked.n !== node.id || typeof asked.a !== 'string' || typeof asked.by !== 'string' || asked.by === node.id) return;
            void letGo(asked.a, asked.by).catch(() => undefined);
        } catch {
            // not a notice of ours
        }
    };

    /** The listening connection, outside the pool (`ownConnection`), made again after it fails */
    let client: pg.Client | undefined;
    /** The claims channel of the database schema, named once listening */
    let channel = CLAIM_CHANNEL;
    const listen = async (): Promise<void> => {
        const made = await ownConnection(db);
        const lost = (): void => {
            if (client !== made) return;
            client = undefined;
            made.removeAllListeners('notification');
            void made.end().catch(() => undefined);
            if (closed) return;
            report(CLAIMS_CATEGORY, 'The claims listener lost its connection', { node: node.id });
            const again = (): void => {
                if (closed) return;
                listen().catch(() => setTimeout(again, RECONNECT_MS).unref());
            };
            setTimeout(again, RECONNECT_MS).unref();
        };
        made.on('notification', onNotice);
        made.on('error', lost);
        made.on('end', lost);
        client = made;
        channel = await listenInSchema(made, CLAIM_CHANNEL);
    };
    await listen();
    return {
        node: patient,
        close: async () => {
            closed = true;
            const open = client;
            client = undefined;
            if (open === undefined) return;
            await unlistenInSchema(open, channel).catch(() => undefined);
            open.removeAllListeners();
            open.on('error', () => undefined);
            await open.end().catch(() => undefined);
        }
    };
}

/**
 * A node whose claims and writes wait, up to `waitMs` (a lease plus a margin by default), for a namespace that is held
 * elsewhere or moving (another server holds it, or hands it over right now) instead of failing at once; `ask` asks its
 * holder to let it go, again every 250 ms while it waits
 */
export function patientNode(
    node: Pick<OwnerNode, 'id' | 'claim' | 'authorityOf' | 'write'>,
    options: { readonly waitMs?: number; readonly ask?: (address: string) => Promise<void>; readonly closed?: () => boolean } = {}
): Pick<OwnerNode, 'claim' | 'authorityOf' | 'write'> {
    const waitMs = options.waitMs ?? LEASE_MS + MARGIN_MS;
    const closed = options.closed ?? ((): boolean => false);
    const pause = (): Promise<void> => new Promise((done) => setTimeout(done, RETRY_MS));
    /** Asks the holder again when it is time; the holder may have taken the namespace back meanwhile */
    const asking = (address: string): (() => Promise<void>) => {
        let asked = 0;
        return async () => {
            if (options.ask === undefined || Date.now() - asked < ASK_EVERY_MS) return;
            asked = Date.now();
            await options.ask(address);
        };
    };
    return {
        claim: async (address) => {
            const until = Date.now() + waitMs;
            const ask = asking(address);
            for (;;) {
                if (await node.claim(address)) return true;
                if (closed() || Date.now() > until) {
                    report(CLAIMS_CATEGORY, 'Namespace still held by another server', { node: node.id, address, waitedMs: waitMs });
                    return false;
                }
                await ask();
                await pause();
            }
        },
        authorityOf: (address) => node.authorityOf(address),
        write: async (address: string, change: Change, via?: string, access?: Access): Promise<WriteOutcome> => {
            const until = Date.now() + waitMs;
            const ask = asking(address);
            for (;;) {
                const outcome = await node.write(address, change, via, access);
                if (outcome.result !== 'rejected' || outcome.code !== 'unavailable' || closed() || Date.now() > until) return outcome;
                await ask();
                await pause();
            }
        }
    };
}
