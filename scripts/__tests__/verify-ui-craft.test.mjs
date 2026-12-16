import { describe, expect, it } from 'vitest';
import { auditUiCraft } from '../verify-ui-craft.mjs';

describe('verify-ui-craft (AI Yak Harness v6)', () => {
    it('flags raw emoji and hardcoded Cyrillic in JSX while ignoring comments', () => {
        const { violations } = auditUiCraft([
            {
                relPath: 'src/features/demo/BadView.tsx',
                content: `
                    export const BadView = () => (
                        <div>
                            {/* Комментарий с кириллицей и 🔥 не должен флагаться */}
                            <span>🔥 Сохранить</span>
                        </div>
                    );
                `,
            },
            {
                relPath: 'src/features/demo/GoodView.tsx',
                content: `
                    export const GoodView = () => (
                        <div>
                            {/* Комментарий с кириллицей и 🔥 */}
                            <span>{t('common:save')}</span>
                        </div>
                    );
                `,
            },
        ]);
        expect(violations.map(v => v.rule).sort()).toEqual([
            'UI_HARDCODED_CYRILLIC_JSX',
            'UI_RAW_EMOJI_IN_JSX',
        ]);
    });

    it('flags empty catch {} in src/core/ but allows commented catch', () => {
        const { violations } = auditUiCraft([
            {
                relPath: 'src/core/services/bad.ts',
                content: `try { run(); } catch {}`,
            },
            {
                relPath: 'src/core/services/good.ts',
                content: `try { run(); } catch { /* intentional offline fallback */ }`,
            },
        ]);
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('SILENT_CATCH_CORE');
    });
});
