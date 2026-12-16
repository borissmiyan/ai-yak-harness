import { describe, expect, it } from 'vitest';
import { auditAllTCalls, extractDynamicTPrefixes } from '../harness/i18n-audit.mjs';

describe('i18n-audit dynamic prefix gate (AI Yak Harness v8)', () => {
    const localeKeyMap = new Map([
        ['en', new Map([
            ['settings', new Set(['prime.feature_multiTransaction'])],
        ])],
        ['ru', new Map([
            ['settings', new Set(['prime.feature_multiTransaction'])],
        ])],
    ]);

    it('extracts template literal prefixes and catches missing dynamic prefix groups', () => {
        const code = `
            const { t } = useTranslation(['settings']);
            const ok = t(\`prime.feature_\${k}\`);
            const bad = t(\`ghost.item_\${k}\`);
        `;
        expect(extractDynamicTPrefixes(code)).toEqual(['prime.feature_', 'ghost.item_']);

        const { findings } = auditAllTCalls([{ relPath: 'src/Test.tsx', content: code }], localeKeyMap);
        expect(findings).toHaveLength(2);
        expect(findings[0].rule).toBe('I18N_DYNAMIC_PREFIX_MISSING');
        expect(findings[0].target).toContain('ghost.item_*');
    });
});
