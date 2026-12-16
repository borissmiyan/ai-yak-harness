import { describe, expect, it } from 'vitest';
import { auditAllTCalls, findUnusedLocaleKeys } from '../harness/i18n-audit.mjs';

describe('i18n-audit (AI Yak Harness v6)', () => {
    const localeKeyMap = new Map([
        ['en', new Map([
            ['common', new Set(['save', 'cancel', 'unused_orphan'])],
            ['settings', new Set(['title'])],
        ])],
        ['ru', new Map([
            ['common', new Set(['save', 'cancel', 'unused_orphan'])],
            ['settings', new Set(['title'])],
        ])],
    ]);

    it('detects missing static t() keys and passes valid namespaced/inferred keys', () => {
        const { findings, referencedKeys } = auditAllTCalls([
            {
                relPath: 'src/features/settings/Page.tsx',
                content: `
                    const { t } = useTranslation(['settings', 'common']);
                    const a = t('title');
                    const b = t('common:save');
                    const c = t('settings:typo_missing_key');
                `,
            },
        ], localeKeyMap);

        expect(findings).toHaveLength(2);
        expect(findings[0].rule).toBe('I18N_MISSING_KEY');
        expect(findings[0].target).toContain('settings:typo_missing_key');

        const unused = findUnusedLocaleKeys(localeKeyMap, referencedKeys);
        expect(unused).toContain('common:unused_orphan');
        expect(unused).not.toContain('common:save');
    });
});
