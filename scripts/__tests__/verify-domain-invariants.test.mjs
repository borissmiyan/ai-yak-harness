import { describe, it, expect } from 'vitest';
import { auditDomainInvariants } from '../verify-domain-invariants.mjs';
import { verifyLearnedFixtures } from '../harness-learn.mjs';

describe('verify-domain-invariants & harness-learn (Harness v2)', () => {
    it('enforces multi-tenant privacy guards from repo-profile and learned rules', () => {
        const profile = {
            overrides: {
                privacyGuards: [
                    {
                        id: 'FAMILY_CONTEXT_PRIVACY',
                        axis: 'family_group_id',
                        paths: ['src/core/context/'],
                        requiredTokens: ['isFamilyLoading', 'isEntityVisibleToUser'],
                    },
                ],
            },
            baseline: {},
        };
        const learned = {
            rules: [
                {
                    id: 'NO_LEGACY_TMA_APP_LINK',
                    pattern: '/app\\?startapp=',
                    excludePaths: ['tribute'],
                    message: 'Use /yak?startapp= instead of legacy /app?startapp=',
                    fixtures: {
                        mustFail: ['https://t.me/yak_finbot/app?startapp=family_join_1'],
                        mustPass: ['https://t.me/yak_finbot/yak?startapp=family_join_1'],
                    },
                },
            ],
        };

        expect(verifyLearnedFixtures(learned).ok).toBe(true);

        const badFiles = [
            {
                relPath: 'src/core/context/DebtsContext.tsx',
                content: `const rows = await db.debts.where('family_group_id').above('').toArray();`,
            },
            {
                relPath: 'src/features/share.ts',
                content: `const url = 'https://t.me/yak_finbot/app?startapp=join_123';`,
            },
        ];

        const { violations } = auditDomainInvariants(badFiles, profile, learned);
        expect(violations.some(v => v.rule === 'FAMILY_CONTEXT_PRIVACY')).toBe(true);
        expect(violations.some(v => v.rule === 'NO_LEGACY_TMA_APP_LINK')).toBe(true);
    });

    it('rejects unsafe ReDoS learned rules in verifyLearnedFixtures', () => {
        const unsafe = {
            rules: [
                {
                    id: 'BAD_REDOS',
                    pattern: '(a+)+$',
                    message: 'bad',
                    fixtures: { mustFail: ['aaa'], mustPass: ['bbb'] },
                },
            ],
        };
        const res = verifyLearnedFixtures(unsafe);
        expect(res.ok).toBe(false);
        expect(res.errors[0]).toContain('anti-ReDoS');
    });

    it('blocks direct string methods (.trim/.startsWith) on *_id fields to prevent BIGINT TypeError', () => {
        const files = [
            {
                relPath: 'src/features/analytics/engine.ts',
                content: `export function key(r: any) { return r.equipment_id.trim(); }`,
            },
            {
                relPath: 'src/features/analytics/safe.ts',
                content: `export function safeKey(r: any) { return String(r.equipment_id ?? '').trim(); }`,
            },
            {
                relPath: 'src/features/analytics/guarded.ts',
                content: `export function guarded(r: any) { return typeof r.client_id === 'string' ? r.client_id.trim() : ''; }`,
            },
        ];

        const { violations } = auditDomainInvariants(files, { baseline: {} }, { rules: [] });
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('UNSAFE_STRING_METHOD_ON_RUNTIME_ID');
        expect(violations[0].file).toBe('src/features/analytics/engine.ts');
    });
});
