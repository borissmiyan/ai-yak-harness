import { describe, expect, it } from 'vitest';
import { auditUiCraft } from '../verify-ui-craft.mjs';

describe('verify-ui-craft icon-button a11y (AI Yak Harness v6.5)', () => {
    it('flags icon-only <button> with arrow onClick missing aria-label, allows labeled or text buttons', () => {
        const { violations } = auditUiCraft([
            {
                relPath: 'src/features/demo/BadBtn.tsx',
                content: `
                    export const BadBtn = () => (
                        <button onClick={() => closeModal()} className="p-2">
                            <X size={18} />
                        </button>
                    );
                `,
            },
            {
                relPath: 'src/features/demo/GoodBtns.tsx',
                content: `
                    export const GoodBtns = (props: any) => (
                        <div>
                            <button onClick={() => closeModal()} aria-label="Close"><X size={18} /></button>
                            <button onClick={() => add()}><Plus size={18} /> {t('add')}</button>
                            <button {...props}><Edit size={18} /></button>
                        </div>
                    );
                `,
            },
        ]);
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('UI_ICON_BUTTON_NO_ARIA');
        expect(violations[0].file).toContain('BadBtn.tsx');
    });
});
