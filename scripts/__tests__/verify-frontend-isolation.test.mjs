import { describe, it, expect } from 'vitest';
import { auditFrontendIsolation } from '../verify-frontend-isolation.mjs';

const sampleProfile = {
    detected: {
        frontend: {
            stores: [
                { file: 'src/core/store/authStore.ts', name: 'useAuthStore' },
                { file: 'src/core/store/converterStore.ts', name: 'useConverterStore' },
                { file: 'src/core/store/uiStore.ts', name: 'useUiStore' },
            ],
            resetLocations: ['src/core/store/authStore.ts'],
            mfaFlagName: 'isMfaChallengeRequired',
        },
    },
    overrides: {
        storeScopes: {
            'src/core/store/authStore.ts': 'user-scoped',
            'src/core/store/converterStore.ts': 'user-scoped',
            'src/core/store/uiStore.ts': 'ui-only',
        },
    },
    baseline: {},
};

describe('verify-frontend-isolation (Harness v2)', () => {
    it('detects unchecked setSession error, mutation_queue without owner_user_id, unreset user-scoped store, and unguarded Realtime channel', () => {
        const files = [
            {
                relPath: 'src/core/store/authStore.ts',
                content: `
                    export const logout = async () => {
                        await supabase.auth.setSession({ access_token: 'a', refresh_token: 'b' });
                    };
                `,
            },
            {
                relPath: 'src/core/context/AccountsContext.tsx',
                content: `
                    await db.mutation_queue.add({ table: 'accounts', operation: 'CREATE', payload: {} });
                    supabase.channel('accounts_changes').subscribe();
                    useQuery({ queryKey: ['items', user?.id], queryFn: () => fetchItems(user.id) });
                `,
            },
        ];

        const { violations } = auditFrontendIsolation(files, sampleProfile);
        const rules = violations.map(v => v.rule);
        expect(rules).toContain('FE_SETSESSION_UNCHECKED_ERROR');
        expect(rules).toContain('FE_MUTATION_QUEUE_NO_OWNER');
        expect(rules).toContain('FE_STORE_NOT_RESET');
        expect(rules).toContain('FE_REALTIME_UNGUARDED');
        expect(rules).toContain('FE_USEQUERY_UNGUARDED_MFA');
    });

    it('passes when setSession checks { error }, mutation_queue sets owner_user_id, user-scoped store is reset, and Realtime checks MFA', () => {
        const files = [
            {
                relPath: 'src/core/store/authStore.ts',
                content: `
                    export const logout = async () => {
                        const { error } = await supabase.auth.setSession({ access_token: 'a', refresh_token: 'b' });
                        useConverterStore.getState().reset();
                    };
                `,
            },
            {
                relPath: 'src/core/context/AccountsContext.tsx',
                content: `
                    await db.mutation_queue.add({ table: 'accounts', operation: 'CREATE', owner_user_id: uid, payload: {} });
                    if (!isMfaChallengeRequired) supabase.channel('accounts_changes').subscribe();
                `,
            },
        ];

        const { violations } = auditFrontendIsolation(files, sampleProfile);
        expect(violations).toEqual([]);
    });
});
