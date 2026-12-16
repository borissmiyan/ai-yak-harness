import { describe, it, expect } from 'vitest';
import { auditBackendFunctions } from '../verify-backend-auth.mjs';

const sampleProfile = {
    detected: {
        backend: {
            customAuthHelpers: ['resolveAuthenticatedUserId'],
            mfaHelpers: ['isMfaAal2Satisfied'],
        },
        database: {
            tablesWithUserId: ['accounts', 'transactions', 'debts'],
        },
    },
    overrides: {
        sensitiveFunctions: ['delete-account'],
        centralizedEnvVars: [
            {
                envVar: 'TELEGRAM_BOT_TOKEN',
                helper: 'resolveTelegramBotToken',
                allowedFiles: ['supabase/functions/_shared/auth.ts'],
            },
        ],
    },
    baseline: {},
};

describe('verify-backend-auth (Harness v2)', () => {
    it('detects raw auth.getUser, missing verify_jwt=false, missing MFA guard, env bypass, and unscoped supabaseAdmin IDOR', () => {
        const files = [
            {
                relPath: 'supabase/functions/delete-account/index.ts',
                content: `
                    const { data } = await supabase.auth.getUser(token);
                    const bot = Deno.env.get("TELEGRAM_BOT_TOKEN");
                    await supabaseAdmin.from('accounts').delete().eq('id', accountId);
                `,
            },
            {
                relPath: 'supabase/functions/custom-fn/index.ts',
                content: `const userId = await resolveAuthenticatedUserId(req, supabaseAdmin);`,
            },
        ];

        const { violations } = auditBackendFunctions(files, {
            profile: sampleProfile,
            configVerifyJwtMap: new Map(),
        });

        const rules = violations.map(v => v.rule);
        expect(rules).toContain('EF_RAW_GET_USER');
        expect(rules).toContain('EF_MISSING_MFA_GUARD');
        expect(rules).toContain('EF_CENTRALIZED_ENV_BYPASS');
        expect(rules).toContain('EF_ADMIN_UNSCOPED_MUTATION');
        expect(rules).toContain('EF_MISSING_VERIFY_JWT_FALSE');
    });

    it('passes when custom auth, MFA guard, config.toml verify_jwt=false, token helper, and user_id scoping are used', () => {
        const files = [
            {
                relPath: 'supabase/functions/delete-account/index.ts',
                content: `
                    const userId = await resolveAuthenticatedUserId(req, supabaseAdmin);
                    const ok = await isMfaAal2Satisfied(req, supabaseAdmin, userId);
                    const bot = resolveTelegramBotToken();
                    await supabaseAdmin.from('accounts').delete().eq('id', accountId).eq('user_id', userId);
                `,
            },
        ];

        const { violations } = auditBackendFunctions(files, {
            profile: sampleProfile,
            configVerifyJwtMap: new Map([['delete-account', false]]),
        });
        expect(violations).toEqual([]);
    });
});
