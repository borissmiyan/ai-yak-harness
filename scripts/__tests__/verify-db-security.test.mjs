import { describe, it, expect } from 'vitest';
import { buildCumulativeSqlState } from '../harness/sql-parser.mjs';
import { auditCumulativeSqlSecurity } from '../verify-db-security.mjs';
import { validateTsSupabaseQueries } from '../verify-schema-drift.mjs';

describe('verify-db-security & schema-drift TS queries (Harness v2)', () => {
    it('catches missing REVOKE FROM PUBLIC, missing search_path, IDOR p_user_id, and lost SECURITY DEFINER', () => {
        const state = buildCumulativeSqlState([
            {
                file: '001_bad.sql',
                sql: `
                    CREATE FUNCTION public.steal_xp(p_user_id UUID) RETURNS void
                    LANGUAGE plpgsql SECURITY DEFINER AS $$
                    BEGIN
                        UPDATE public.profiles SET xp = 9999 WHERE id = p_user_id;
                    END;
                    $$;

                    CREATE FUNCTION public.was_definer() RETURNS void
                    LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
                    BEGIN PERFORM 1; END;
                    $$;
                    REVOKE ALL ON FUNCTION public.was_definer() FROM PUBLIC;
                `,
            },
            {
                file: '002_downgrade.sql',
                sql: `
                    CREATE OR REPLACE FUNCTION public.was_definer() RETURNS void
                    LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
                    BEGIN PERFORM 1; END;
                    $$;
                `,
            },
        ]);

        const { violations } = auditCumulativeSqlSecurity(state, { overrides: {}, baseline: {} });
        const rules = violations.map(v => `${v.rule}:${v.key}`);
        expect(rules).toContain('DB_SEARCH_PATH_MISSING:DB_SEARCH_PATH_MISSING:steal_xp(uuid)');
        expect(rules).toContain('DB_PUBLIC_EXEC_NOT_REVOKED:DB_PUBLIC_EXEC_NOT_REVOKED:steal_xp(uuid)');
        expect(rules).toContain('DB_IDOR_MISSING_AUTH_UID:DB_IDOR_MISSING_AUTH_UID:steal_xp(uuid)');
        expect(rules).toContain('DB_LOST_SECURITY_DEFINER:DB_LOST_SECURITY_DEFINER:was_definer()');
    });

    it('catches open USING (true) RLS on PII tables and unprotected serverOwnedColumns', () => {
        const state = buildCumulativeSqlState([
            {
                file: '001.sql',
                sql: `
                    CREATE TABLE public.profiles (id uuid, is_premium boolean, xp int);
                    CREATE POLICY "open" ON public.profiles FOR SELECT USING (true);
                    CREATE FUNCTION public.guard_profiles() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN
                        IF NEW.is_premium IS DISTINCT FROM OLD.is_premium THEN RAISE EXCEPTION 'no'; END IF;
                        RETURN NEW;
                    END;
                    $$;
                    CREATE TRIGGER trg_guard BEFORE UPDATE ON public.profiles
                    FOR EACH ROW EXECUTE FUNCTION public.guard_profiles();
                `,
            },
        ]);

        const { violations } = auditCumulativeSqlSecurity(state, {
            overrides: {
                piiTables: ['profiles'],
                serverOwnedColumns: { profiles: ['is_premium', 'xp'] },
            },
            baseline: {},
        });
        expect(violations.some(v => v.rule === 'DB_PII_OPEN_RLS')).toBe(true);
        expect(violations.some(v => v.rule === 'DB_SERVER_COLUMN_UNPROTECTED' && v.key.endsWith('profiles.xp'))).toBe(true);
        expect(violations.some(v => v.key.endsWith('profiles.is_premium'))).toBe(false);
    });

    it('validates TS .from().select() columns while ignoring PostgREST relations, aliases, and JSON ops', () => {
        const snapshot = {
            tables: {
                profiles: { columns: ['id', 'full_name', 'subscription_tier'] },
                accounts: { columns: ['id', 'user_id', 'name'] },
            },
        };
        const badCode = `supabase.from('profiles').select('id, language, first_name')`;
        const badRes = validateTsSupabaseQueries(badCode, snapshot, 'fn.ts');
        expect(badRes.map(v => v.column)).toEqual(['language', 'first_name']);

        const goodCode = `supabase.from('accounts').select('id, label:name, meta->>key, profiles!inner(full_name), *')`;
        expect(validateTsSupabaseQueries(goodCode, snapshot, 'good.ts')).toEqual([]);
    });
});
