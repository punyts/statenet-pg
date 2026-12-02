import { randomUUID } from 'node:crypto';
import type { EditorViewStore, PublishedPage, PublishedPageStore, PublishInput } from '@punyts/statenet/edge';
import type { Database } from '../../index.js';

/** The edits of the server's own pages that admins published (`magnetic_page`), one per page name */
export class PublishedPages implements PublishedPageStore {
    constructor(private readonly db: Database) {}

    async stampOf(name: string): Promise<string | undefined> {
        return (await this.db.query<{ stamp: string }>('SELECT stamp FROM magnetic_page WHERE name = $1', [name])).rows[0]?.stamp;
    }

    async get(name: string): Promise<PublishedPage | undefined> {
        const row = (
            await this.db.query<{ stamp: string; base: string; document: Record<string, unknown>; icons: Record<string, string>; parts: unknown[]; published_by: string; published_at: Date }>(
                'SELECT stamp, base, document, icons, parts, published_by, published_at FROM magnetic_page WHERE name = $1',
                [name]
            )
        ).rows[0];
        return row === undefined ? undefined : { stamp: row.stamp, base: row.base, document: row.document, icons: row.icons, parts: row.parts, by: row.published_by, at: row.published_at };
    }

    async publish(name: string, input: PublishInput): Promise<void> {
        await this.db.query(
            `INSERT INTO magnetic_page (name, stamp, base, document, icons, parts, english, published_by, published_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
             ON CONFLICT (name) DO UPDATE SET stamp = EXCLUDED.stamp, base = EXCLUDED.base, document = EXCLUDED.document, icons = EXCLUDED.icons, parts = EXCLUDED.parts, english = EXCLUDED.english, published_by = EXCLUDED.published_by, published_at = EXCLUDED.published_at`,
            [name, randomUUID(), input.base, JSON.stringify(input.document), JSON.stringify(input.icons), JSON.stringify(input.parts), JSON.stringify(input.english), input.by]
        );
    }

    async remove(name: string): Promise<void> {
        await this.db.query('DELETE FROM magnetic_page WHERE name = $1', [name]);
    }
}

/** Where each person left each view of the editor, per app (`editor_view`) */
export class PgEditorViews implements EditorViewStore {
    constructor(private readonly db: Database) {}

    async of(userId: string, appId: string, view: string): Promise<unknown> {
        return (await this.db.query<{ value: unknown }>('SELECT value FROM editor_view WHERE user_id = $1 AND app_id = $2 AND view = $3', [userId, appId, view])).rows[0]?.value;
    }

    async keep(userId: string, appId: string, view: string, value: unknown, at: Date): Promise<void> {
        await this.db.query(
            `INSERT INTO editor_view (user_id, app_id, view, value, kept_at) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (user_id, app_id, view) DO UPDATE SET value = $4, kept_at = $5`,
            [userId, appId, view, JSON.stringify(value), at]
        );
    }
}
