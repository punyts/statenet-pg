import type { Database } from '../../index.js';
import { isLanguage, isMode, languageOf, type PreferenceStore, type Preferences } from '@punyts/statenet/edge';


/**
 * Each person's preferences (`user_preference`). A person who never chose has the system's mode and the language
 * their browser asks for
 */
export class PgPreferences implements PreferenceStore {
    constructor(private readonly db: Database) {}

    async read(userId: string, acceptLanguage: string | undefined): Promise<Preferences> {
        const stored = (await this.db.query<{ prefs: { mode?: unknown; language?: unknown } }>('SELECT prefs FROM user_preference WHERE user_id = $1', [userId])).rows[0]?.prefs;
        return {
            mode: isMode(stored?.mode) ? stored.mode : 'system',
            language: isLanguage(stored?.language) ? stored.language : languageOf(acceptLanguage)
        };
    }

    /** Keeps the choices given over the stored ones, and answers what holds now */
    async write(userId: string, acceptLanguage: string | undefined, change: Partial<Preferences>): Promise<Preferences> {
        const now = { ...(await this.read(userId, acceptLanguage)), ...change };
        await this.db.query('INSERT INTO user_preference (user_id, prefs, updated_at) VALUES ($1, $2, now()) ON CONFLICT (user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()', [userId, JSON.stringify(now)]);
        return now;
    }
}
