import { describe, expect, it } from 'vitest';
import { selectGatesForChangedFiles } from '../harness-run.mjs';

describe('harness-run --changed (AI Yak Harness v6)', () => {
    it('returns empty array when no files are staged', () => {
        expect(selectGatesForChangedFiles([])).toEqual([]);
    });

    it('maps locale edits strictly to i18n gate and migration edits to db gates', () => {
        expect(selectGatesForChangedFiles(['public/locales/ru/common.json'])).toEqual([
            'verify-ui-and-i18n-hygiene',
        ]);
        expect(selectGatesForChangedFiles(['supabase/migrations/001.sql'])).toEqual([
            'verify-db-security',
            'verify-db-schema-queries',
            'verify-migration-safety',
            'verify-sql-smoke',
        ]);
    });

    it('runs ALL gates when .harness/* or scripts/* change', () => {
        const all = selectGatesForChangedFiles(['.harness/repo-profile.json']);
        expect(all.length).toBeGreaterThanOrEqual(12);
        expect(all).toContain('verify-privacy-and-errors');
        expect(all).toContain('verify-ui-craft');
    });
});
