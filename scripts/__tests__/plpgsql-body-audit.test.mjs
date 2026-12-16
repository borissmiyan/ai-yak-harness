import { describe, expect, it } from 'vitest';
import { auditPlpgsqlBodies, extractActiveSqlFunctions } from '../harness/plpgsql-body-audit.mjs';

describe('plpgsql-body-audit (AI Yak Harness v6)', () => {
    const tableCols = new Map([
        ['profiles', new Set(['id', 'subscription_tier', 'is_premium'])],
        ['transactions', new Set(['id', 'user_id', 'amount', 'updated_at'])],
    ]);

    it('detects missing column in INSERT and UPDATE inside active PL/pgSQL body', () => {
        const fns = extractActiveSqlFunctions([
            {
                file: '001.sql',
                sql: `
                    CREATE OR REPLACE FUNCTION public.fn_bad(p_id uuid) RETURNS void AS $body$
                    BEGIN
                        INSERT INTO public.transactions (id, ghost_col) VALUES (p_id, 1);
                        UPDATE public.profiles p SET is_premium = true, phantom_flag = false WHERE p.id = p_id;
                    END;
                    $body$ LANGUAGE plpgsql;
                `,
            },
        ]);
        const findings = auditPlpgsqlBodies(Array.from(fns.values()), tableCols);
        expect(findings.map(f => f.rule)).toEqual([
            'PLPGSQL_INSERT_COLUMN_MISSING',
            'PLPGSQL_UPDATE_COLUMN_MISSING',
        ]);
    });

    it('uses cumulative active function body (older buggy migration overwritten by newer fix)', () => {
        const fns = extractActiveSqlFunctions([
            {
                file: '001.sql',
                sql: `
                    CREATE FUNCTION public.fn_demo(p_id uuid) RETURNS void AS $$
                    BEGIN
                        UPDATE public.profiles SET old_removed_col = 1 WHERE id = p_id;
                    END;
                    $$ LANGUAGE plpgsql;
                `,
            },
            {
                file: '002.sql',
                sql: `
                    CREATE OR REPLACE FUNCTION public.fn_demo(p_id uuid) RETURNS void AS $$
                    BEGIN
                        UPDATE public.profiles SET is_premium = true WHERE id = p_id;
                    END;
                    $$ LANGUAGE plpgsql;
                `,
            },
        ]);
        const findings = auditPlpgsqlBodies(Array.from(fns.values()), tableCols);
        expect(findings).toHaveLength(0);
    });

    it('ignores non-public schemas, temp tables, comments, and ON CONFLICT DO UPDATE', () => {
        const fns = extractActiveSqlFunctions([
            {
                file: '003.sql',
                sql: `
                    CREATE OR REPLACE FUNCTION public.fn_clean(p_id uuid) RETURNS void AS $$
                    BEGIN
                        -- UPDATE public.profiles SET fake_in_comment = 1;
                        CREATE TEMP TABLE tmp_stage (a int);
                        INSERT INTO tmp_stage (a) VALUES (1);
                        INSERT INTO auth.identities (fake_auth_col) VALUES (1);
                        INSERT INTO public.transactions (id, amount) VALUES (p_id, 10)
                        ON CONFLICT (id) DO UPDATE SET amount = COALESCE(EXCLUDED.amount, 0);
                    END;
                    $$ LANGUAGE plpgsql;
                `,
            },
        ]);
        const findings = auditPlpgsqlBodies(Array.from(fns.values()), tableCols);
        expect(findings).toHaveLength(0);
    });
});
