import { describe, expect, it } from 'vitest';
import { auditMigrationSafety } from '../verify-migration-safety.mjs';

describe('verify-migration-safety (AI Yak Harness v6.5)', () => {
    it('flags ALTER TABLE ADD COLUMN NOT NULL without DEFAULT and unacknowledged DROP TABLE/COLUMN', () => {
        const { violations } = auditMigrationSafety([
            {
                file: '001_bad.sql',
                sql: `
                    ALTER TABLE public.profiles
                        ADD COLUMN required_flag boolean NOT NULL,
                        ADD COLUMN safe_flag boolean NOT NULL DEFAULT false;
                    DROP TABLE public.legacy_table;
                `,
            },
        ]);
        expect(violations.map(v => v.rule).sort()).toEqual([
            'MIGRATION_DESTRUCTIVE_DROP',
            'MIGRATION_NOT_NULL_NO_DEFAULT',
        ]);
    });

    it('ignores commented rollbacks, ALTER PUBLICATION DROP TABLE, CREATE TABLE, and temp tables', () => {
        const { violations } = auditMigrationSafety([
            {
                file: '002_safe.sql',
                sql: `
                    -- Rollback: DROP TABLE public.accounts;
                    CREATE TABLE public.fresh_tbl (id uuid NOT NULL);
                    CREATE TEMP TABLE tmp_work (id int);
                    DROP TABLE tmp_work;
                    ALTER PUBLICATION powersync DROP TABLE transactions;
                `,
            },
        ]);
        expect(violations).toHaveLength(0);
    });
});
