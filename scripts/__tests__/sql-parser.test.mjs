import { describe, it, expect } from 'vitest';
import {
    splitSqlStatements,
    normalizeArgTypes,
    buildCumulativeSqlState,
} from '../harness/sql-parser.mjs';

describe('sql-parser (Harness v2)', () => {
    it('splits statements with multiple dollar-quoting tags ($$, $function$, $func$, $patch$)', () => {
        const sql = `
            CREATE FUNCTION a() RETURNS void LANGUAGE plpgsql AS $function$
            BEGIN
                PERFORM 'hello; world';
            END;
            $function$;

            CREATE FUNCTION b() RETURNS void LANGUAGE plpgsql AS $patch$
            BEGIN
                PERFORM 1;
            END;
            $patch$;
        `;
        const stmts = splitSqlStatements(sql);
        expect(stmts).toHaveLength(2);
        expect(stmts[0]).toContain('$function$');
        expect(stmts[1]).toContain('$patch$');
    });

    it('normalizes parameter lists so CREATE FUNCTION matches REVOKE/DROP signatures', () => {
        expect(normalizeArgTypes('p_user_id UUID, p_type TEXT DEFAULT \'voice\'')).toBe('uuid,text');
        expect(normalizeArgTypes('uuid, character varying')).toBe('uuid,text');
        expect(normalizeArgTypes('IN p_id int4, OUT ok boolean')).toBe('integer');
    });

    it('tracks cumulative SECURITY DEFINER, search_path, REVOKE PUBLIC, and lost SECURITY DEFINER', () => {
        const state = buildCumulativeSqlState([
            {
                file: '001_init.sql',
                sql: `
                    CREATE FUNCTION public.claim_reward(p_user_id UUID) RETURNS void
                    LANGUAGE plpgsql SECURITY DEFINER AS $func$
                    BEGIN
                        PERFORM 1;
                    END;
                    $func$;
                `,
            },
            {
                file: '002_harden.sql',
                sql: `
                    ALTER FUNCTION public.claim_reward(uuid) SET search_path = public, pg_temp;
                    REVOKE ALL ON FUNCTION public.claim_reward(uuid) FROM PUBLIC, anon;
                    GRANT EXECUTE ON FUNCTION public.claim_reward(uuid) TO authenticated;
                `,
            },
            {
                file: '003_regression.sql',
                sql: `
                    CREATE OR REPLACE FUNCTION public.claim_reward(p_user_id UUID) RETURNS void
                    LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
                    BEGIN
                        IF auth.uid() <> p_user_id THEN RAISE EXCEPTION 'denied'; END IF;
                    END;
                    $$;
                `,
            },
        ]);

        const fn = state.functions.get('claim_reward(uuid)');
        expect(fn).toBeDefined();
        expect(fn.hasSearchPath).toBe(true);
        expect(fn.revokedFromPublic).toBe(true);
        expect(fn.revokedFromAnon).toBe(true);
        expect(fn.hasAuthUidCheck).toBe(true);
        expect(fn.acceptsUserIdParam).toBe(true);
        expect(fn.isSecurityDefiner).toBe(false);
        expect(fn.lostSecurityDefiner).toBe(true);
    });

    it('tracks CREATE/ALTER/DROP TABLE, VIEW, POLICY, and TRIGGER cumulatively', () => {
        const state = buildCumulativeSqlState([
            {
                file: '001.sql',
                sql: `
                    CREATE TABLE public.profiles (id uuid primary key, old_col text, xp int);
                    ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
                    CREATE POLICY "open_read" ON public.profiles FOR SELECT USING (true);
                    CREATE VIEW public.active_profiles AS SELECT id FROM public.profiles;
                `,
            },
            {
                file: '002.sql',
                sql: `
                    ALTER TABLE public.profiles ADD COLUMN level int;
                    ALTER TABLE public.profiles DROP COLUMN old_col;
                    DROP POLICY "open_read" ON public.profiles;
                    CREATE POLICY "own_read" ON public.profiles FOR SELECT USING (id = (select auth.uid()));
                `,
            },
        ]);

        const tbl = state.tables.get('profiles');
        expect(tbl.rlsEnabled).toBe(true);
        expect(tbl.columns.has('level')).toBe(true);
        expect(tbl.columns.has('old_col')).toBe(false);
        expect(state.tables.get('active_profiles')?.isView).toBe(true);
        expect(state.policies.has('profiles::open_read')).toBe(false);
        expect(state.policies.has('profiles::own_read')).toBe(true);
    });
});
