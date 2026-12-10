import type { Database } from '../../index.js';
import type { PackLicence, PackLicenceStore } from '@punyts/statenet/edge';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The packs each owner bought or leases (`pack_licence`, docs/design/packs.md, "Sold and leased packs"): a row per paid
 * checkout session, so the same news from the provider twice adds nothing. A lease ends with its subscription, a sale
 * when its payment is refunded. A lease's end that comes before its checkout is kept as a row of its own, so the lease
 * is recorded ended
 */
export class PackLicences implements PackLicenceStore {
    constructor(private readonly db: Database) {}

    async granted(input: { readonly owner: string; readonly pack: string; readonly licence: PackLicence; readonly provider: string; readonly session: string; readonly subscription?: string; readonly paymentIntent?: string; readonly by: string }): Promise<boolean> {
        if (!UUID.test(input.owner)) return false;
        const added = await this.db.query(
            `INSERT INTO pack_licence (owner_id, pack, licence, provider, provider_ref, subscription, payment_intent, bought_by, ended_at)
             VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid,
                     (SELECT min(ended_at) FROM pack_licence WHERE provider = $4 AND provider_ref = 'ended:' || $6))
             ON CONFLICT (provider_ref) DO NOTHING`,
            [input.owner, input.pack, input.licence, input.provider, input.session, input.subscription ?? null, input.paymentIntent ?? null, UUID.test(input.by) ? input.by : null]
        );
        return (added.rowCount ?? 0) > 0;
    }

    async ended(input: { readonly owner: string; readonly pack: string; readonly provider: string; readonly subscription: string }): Promise<void> {
        await this.db.query("UPDATE pack_licence SET ended_at = now() WHERE provider = $1 AND subscription = $2 AND licence = 'lease' AND ended_at IS NULL", [input.provider, input.subscription]);
        if (!UUID.test(input.owner)) return;
        await this.db.query(
            `INSERT INTO pack_licence (owner_id, pack, licence, provider, provider_ref, subscription, ended_at)
             VALUES ($1::uuid, $2, 'lease', $3, 'ended:' || $4, $4, now()) ON CONFLICT (provider_ref) DO NOTHING`,
            [input.owner, input.pack, input.provider, input.subscription]
        );
    }

    async refunded(input: { readonly provider: string; readonly paymentIntent: string }): Promise<boolean> {
        const found = await this.db.query('UPDATE pack_licence SET ended_at = coalesce(ended_at, now()) WHERE provider = $1 AND payment_intent = $2', [input.provider, input.paymentIntent]);
        return (found.rowCount ?? 0) > 0;
    }

    async held(owner: string, pack: string): Promise<PackLicence | undefined> {
        if (!UUID.test(owner)) return undefined;
        const rows = (await this.db.query<{ licence: PackLicence }>('SELECT licence FROM pack_licence WHERE owner_id = $1::uuid AND pack = $2 AND ended_at IS NULL', [owner, pack])).rows;
        if (rows.some((row) => row.licence === 'sale')) return 'sale';
        return rows.length > 0 ? 'lease' : undefined;
    }

    async hasSession(owner: string, session: string): Promise<boolean> {
        if (!UUID.test(owner)) return false;
        return (await this.db.query('SELECT 1 FROM pack_licence WHERE owner_id = $1::uuid AND provider_ref = $2', [owner, session])).rows.length > 0;
    }
}
