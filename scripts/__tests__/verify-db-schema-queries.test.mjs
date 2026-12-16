import { describe, it, expect } from 'vitest';
import { auditSchemaQueries, extractTopLevelSelectColumns } from '../verify-db-schema-queries.mjs';
import { extractTopLevelObjectKeys, extractRpcCalls, parseSqlParamNames } from '../harness/query-parser.mjs';

describe('verify-db-schema-queries v5 (Select, Write, Filter, RPC)', () => {
    const tableCols = new Map([
        ['profiles', new Set(['id', 'full_name', 'preferences', 'subscription_tier'])],
        ['error_logs', new Set(['id', 'level', 'message', 'stack_trace', 'url', 'context'])],
    ]);

    const rpcMap = new Map([
        ['process_manual_recurring_payment', new Set(['p_payment_id'])],
        ['fn_check_and_consume_quota', new Set(['p_user_id', 'p_type'])],
    ]);

    it('extracts top-level select columns while ignoring nested joins and JSON paths', () => {
        const cols = extractTopLevelSelectColumns(
            'id, full_name, alias:subscription_tier, preferences->>language, accounts(id, fake_col), count'
        );
        expect(cols).toEqual(['id', 'full_name', 'subscription_tier', 'preferences']);
    });

    it('extracts only depth-0 keys from write objects (ignores nested JSONB, strings, spreads, computed)', () => {
        const keys = extractTopLevelObjectKeys(`
            id,
            preferences: {
                notifications: { email: true, label: "a: { b: 1 }" },
                language: 'ru',
            },
            ...(cond ? { extra_ignored: 1 } : {}),
            [dynamicKey]: 'val',
            /* comment with fake_col: 1 */
            full_name: 'Boris',
        `);
        expect(keys).toEqual(['id', 'preferences', 'full_name']);
    });

    it('detects unknown columns in .select(), .insert(), .update(), .eq(), .order()', () => {
        const files = [
            {
                relPath: 'src/api/test.ts',
                content: `
                    await supabase.from('profiles').select('id, nonexistent_col');
                    await supabase.from('profiles').update({ email: 'a@b.com', preferences: { notifications: true } }).eq('ghost_id', 1);
                    await supabase.from('error_logs').insert([{ level: 'error', telegram_user_id: null, context: { source: 'bot' } }]);
                `,
            },
        ];
        const res = auditSchemaQueries(files, tableCols, {}, rpcMap);
        const rules = res.violations.map(v => `${v.rule}:${v.key}`);
        expect(rules.some(r => r.includes('SCHEMA_QUERY_UNKNOWN_COLUMN') && r.includes('profiles.nonexistent_col'))).toBe(true);
        expect(rules.some(r => r.includes('DB_SCHEMA_WRITE_COLUMN_MISSING') && r.includes('profiles.email'))).toBe(true);
        expect(rules.some(r => r.includes('DB_SCHEMA_FILTER_COLUMN_MISSING') && r.includes('profiles.ghost_id'))).toBe(true);
        expect(rules.some(r => r.includes('DB_SCHEMA_WRITE_COLUMN_MISSING') && r.includes('error_logs.telegram_user_id'))).toBe(true);
        // Nested JSONB keys MUST NOT false-positive
        expect(rules.some(r => r.includes('notifications') || r.includes('source'))).toBe(false);
    });

    it('detects missing RPC functions and unknown RPC parameter names', () => {
        const calls = extractRpcCalls(`
            await supabase.rpc('process_manual_recurring_payment', { p_payment_id: id });
            await supabase.rpc('fn_ghost_rpc', { p_id: 1 });
            await supabase.rpc('fn_check_and_consume_quota', { p_user_id: u, p_wrong_param: 'voice' });
        `);
        expect(calls).toHaveLength(3);

        const res = auditSchemaQueries(
            [{
                relPath: 'src/api/rpc.ts',
                content: `
                    await supabase.rpc('process_manual_recurring_payment', { p_payment_id: id });
                    await supabase.rpc('fn_ghost_rpc', { p_id: 1 });
                    await supabase.rpc('fn_check_and_consume_quota', { p_user_id: u, p_wrong_param: 'voice' });
                `,
            }],
            tableCols,
            {},
            rpcMap
        );
        expect(res.violations.map(v => v.rule)).toEqual(['DB_RPC_MISSING', 'DB_RPC_PARAM_MISSING']);
    });

    it('parses PostgreSQL parameter lists accurately', () => {
        const params = parseSqlParamNames("p_user_id uuid, IN p_amount numeric(10, 2) DEFAULT 0, p_mode text DEFAULT 'merge'");
        expect(Array.from(params)).toEqual(['p_user_id', 'p_amount', 'p_mode']);
    });
});
