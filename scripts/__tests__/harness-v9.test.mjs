import { describe, it, expect } from 'vitest';
import { auditUiCraft } from '../verify-ui-craft.mjs';
import { auditUiAndI18n } from '../verify-ui-and-i18n-hygiene.mjs';
import { auditAsyncHygiene } from '../verify-async-hygiene.mjs';
import { auditFinancialMath } from '../verify-financial-math.mjs';

describe('AI Yak Harness v9 Rules', () => {
    describe('UI Craft Layout & Mobile Gates (verify-ui-craft)', () => {
        it('UI_MOBILE_FIXED_VH flags arbitrary [Nvh] in mobile UI but allows dvh and lg:h-[80vh]', () => {
            const bad = auditUiCraft([{
                relPath: 'src/shared/ui/ModalBody.tsx',
                content: `export const ModalBody = () => <div className="max-h-[70vh] overflow-y-auto">Hi</div>;`,
            }]);
            expect(bad.violations.some(v => v.rule === 'UI_MOBILE_FIXED_VH')).toBe(true);

            const good = auditUiCraft([{
                relPath: 'src/shared/ui/ModalBody.tsx',
                content: `export const ModalBody = () => <div className="max-h-[70dvh] lg:h-[80vh]">Hi</div>;`,
            }]);
            expect(good.violations.some(v => v.rule === 'UI_MOBILE_FIXED_VH')).toBe(false);
        });

        it('UI_SCROLL_MISSING_MIN_H_0 flags flex-1 overflow-y-auto without min-h-0', () => {
            const bad = auditUiCraft([{
                relPath: 'src/features/debts/SplitDebtForm.tsx',
                content: `export const F = () => <div className="flex-1 overflow-y-auto p-4">Body</div>;`,
            }]);
            expect(bad.violations.some(v => v.rule === 'UI_SCROLL_MISSING_MIN_H_0')).toBe(true);

            const good = auditUiCraft([{
                relPath: 'src/features/debts/SplitDebtForm.tsx',
                content: `export const F = () => <div className="flex-1 min-h-0 overflow-y-auto p-4">Body</div>;`,
            }]);
            expect(good.violations.some(v => v.rule === 'UI_SCROLL_MISSING_MIN_H_0')).toBe(false);
        });

        it('UI_FLEX_MISSING_MIN_W_0 flags flex-1 on input/truncate without min-w-0 but ignores spacers', () => {
            const bad = auditUiCraft([{
                relPath: 'src/features/debts/DebtFormSections.tsx',
                content: `export const F = () => <input className="flex-1 text-sm" />;`,
            }]);
            expect(bad.violations.some(v => v.rule === 'UI_FLEX_MISSING_MIN_W_0')).toBe(true);

            const good = auditUiCraft([{
                relPath: 'src/features/debts/DebtFormSections.tsx',
                content: `export const F = () => <><div className="h-px flex-1 bg-white/10" /><input className="flex-1 min-w-0 text-sm" /></>;`,
            }]);
            expect(good.violations.some(v => v.rule === 'UI_FLEX_MISSING_MIN_W_0')).toBe(false);
        });

        it('UI_TOUCH_TARGET_TOO_SMALL flags icon button with p-1 without min-h-11/44px, allows p-2 and min-h-[44px]', () => {
            const bad = auditUiCraft([{
                relPath: 'src/shared/ui/ModalHeader.tsx',
                content: `export const H = () => <button aria-label="Close" className="p-1 rounded"><X size={16} /></button>;`,
            }]);
            expect(bad.violations.some(v => v.rule === 'UI_TOUCH_TARGET_TOO_SMALL')).toBe(true);

            const good = auditUiCraft([{
                relPath: 'src/shared/ui/ModalHeader.tsx',
                content: `export const H = () => <><button aria-label="Close" className="p-1 min-h-[44px] min-w-[44px]"><X size={16} /></button><button aria-label="Alt" className="p-2"><X size={18} /></button></>;`,
            }]);
            expect(good.violations.some(v => v.rule === 'UI_TOUCH_TARGET_TOO_SMALL')).toBe(false);
        });

        it('UI_INLINE_TAILWIND_TOKEN flags Tailwind token in style color/backgroundColor, allows var(--...) and color-mix()', () => {
            const bad = auditUiCraft([{
                relPath: 'src/features/budget/BudgetOverview.tsx',
                content: `export const B = () => <span style={{ color: 'accent-primary' }}>100</span>;`,
            }]);
            expect(bad.violations.some(v => v.rule === 'UI_INLINE_TAILWIND_TOKEN')).toBe(true);

            const good = auditUiCraft([{
                relPath: 'src/features/budget/BudgetOverview.tsx',
                content: `export const B = () => <span style={{ color: 'var(--accent-primary)', backgroundColor: 'color-mix(in srgb, #000 10%, transparent)' }}>100</span>;`,
            }]);
            expect(good.violations.some(v => v.rule === 'UI_INLINE_TAILWIND_TOKEN')).toBe(false);
        });

        it('UI_CHART_MOUSE_ONLY flags mouse-only SVG chart without touch handlers', () => {
            const bad = auditUiCraft([{
                relPath: 'src/features/savings/SavingsChartRenderer.tsx',
                content: `export const C = () => <svg onMouseMove={() => {}}><rect /></svg>;`,
            }]);
            expect(bad.violations.some(v => v.rule === 'UI_CHART_MOUSE_ONLY')).toBe(true);

            const good = auditUiCraft([{
                relPath: 'src/features/savings/SavingsChartRenderer.tsx',
                content: `export const C = () => <svg onMouseMove={() => {}} onTouchMove={() => {}}><rect /></svg>;`,
            }]);
            expect(good.violations.some(v => v.rule === 'UI_CHART_MOUSE_ONLY')).toBe(false);
        });
    });

    describe('UI & i18n Locale/Numeric Input Gates (verify-ui-and-i18n-hygiene)', () => {
        it('I18N_HARDCODED_LOCALE_FORMAT flags hardcoded en-US/ru-RU in date/number formatters, allows en-CA', () => {
            const bad = auditUiAndI18n([{
                relPath: 'src/features/budget/DesktopBudgetHistoryPanel.tsx',
                content: `export const f = (d: Date) => d.toLocaleDateString('en-US', { month: 'short' });`,
            }]);
            expect(bad.violations.some(v => v.rule === 'I18N_HARDCODED_LOCALE_FORMAT')).toBe(true);

            const good = auditUiAndI18n([{
                relPath: 'src/features/budget/DesktopBudgetHistoryPanel.tsx',
                content: `export const f = (d: Date, lang: string) => d.toLocaleDateString(lang) + d.toLocaleDateString('en-CA');`,
            }]);
            expect(good.violations.some(v => v.rule === 'I18N_HARDCODED_LOCALE_FORMAT')).toBe(false);
        });

        it('UI_NUMBER_INPUT_PARSEFLOAT_ONCHANGE flags immediate parseFloat(e.target.value) into state setter', () => {
            const bad = auditUiAndI18n([{
                relPath: 'src/features/debts/SplitDebtForm.tsx',
                content: `export const F = () => <input onChange={(e) => setAmount(parseFloat(e.target.value) || 0)} />;`,
            }]);
            expect(bad.violations.some(v => v.rule === 'UI_NUMBER_INPUT_PARSEFLOAT_ONCHANGE')).toBe(true);

            const good = auditUiAndI18n([{
                relPath: 'src/features/debts/SplitDebtForm.tsx',
                content: `export const F = () => <input onChange={(e) => setAmountText(e.target.value)} />;`,
            }]);
            expect(good.violations.some(v => v.rule === 'UI_NUMBER_INPUT_PARSEFLOAT_ONCHANGE')).toBe(false);
        });
    });

    describe('Async Hygiene & Form Stability Gates (verify-async-hygiene)', () => {
        it('ASYNC_UNAWAITED_CALL_IN_SUBMIT_FINALLY flags unawaited onSave inside try/finally submit', () => {
            const bad = auditAsyncHygiene([{
                relPath: 'src/features/savings/SavingsGoalForm.tsx',
                content: `
                    const handleSubmit = async () => {
                        setIsSubmitting(true);
                        try {
                            onSave(payload);
                        } finally {
                            setIsSubmitting(false);
                        }
                    };
                `,
            }]);
            expect(bad.violations.some(v => v.rule === 'ASYNC_UNAWAITED_CALL_IN_SUBMIT_FINALLY')).toBe(true);

            const good = auditAsyncHygiene([{
                relPath: 'src/features/savings/SavingsGoalForm.tsx',
                content: `
                    const handleSubmit = async () => {
                        setIsSubmitting(true);
                        try {
                            await onSave(payload);
                        } finally {
                            setIsSubmitting(false);
                        }
                    };
                `,
            }]);
            expect(good.violations.some(v => v.rule === 'ASYNC_UNAWAITED_CALL_IN_SUBMIT_FINALLY')).toBe(false);
        });

        it('ASYNC_SILENT_CATCH_UI flags catch with only console.error or alert, allows toast/setError/rethrow', () => {
            const bad = auditAsyncHygiene([{
                relPath: 'src/features/expense-groups/ExpenseGroupsScreen.tsx',
                content: `
                    async function load() {
                        try { await fetchGroups(); } catch (e) { console.error(e); }
                    }
                `,
            }]);
            expect(bad.violations.some(v => v.rule === 'ASYNC_SILENT_CATCH_UI')).toBe(true);

            const good = auditAsyncHygiene([{
                relPath: 'src/features/expense-groups/ExpenseGroupsScreen.tsx',
                content: `
                    async function load() {
                        try { await fetchGroups(); } catch (e) { console.error(e); toast.error('Failed'); }
                    }
                `,
            }]);
            expect(good.violations.some(v => v.rule === 'ASYNC_SILENT_CATCH_UI')).toBe(false);
        });

        it('FORM_INIT_EFFECT_VOLATILE_DEPS flags useEffect resetting 2+ form fields on categories/accounts deps', () => {
            const bad = auditAsyncHygiene([{
                relPath: 'src/features/budget/BudgetForm.tsx',
                content: `
                    useEffect(() => {
                        setAmount('0');
                        setCategory('');
                    }, [initialBudget, categories]);
                `,
            }]);
            expect(bad.violations.some(v => v.rule === 'FORM_INIT_EFFECT_VOLATILE_DEPS')).toBe(true);

            const good = auditAsyncHygiene([{
                relPath: 'src/features/budget/BudgetForm.tsx',
                content: `
                    useEffect(() => {
                        setAmount('0');
                        setCategory('');
                    }, [initialBudget?.id, isOpen]);
                `,
            }]);
            expect(good.violations.some(v => v.rule === 'FORM_INIT_EFFECT_VOLATILE_DEPS')).toBe(false);
        });
    });

    describe('Financial Math, Dates & Multi-Currency Gates (verify-financial-math)', () => {
        it('DATE_UTC_SLICE_CALENDAR flags new Date(y, m, 1).toISOString() and new Date("YYYY-MM-DD")', () => {
            const bad = auditFinancialMath([{
                relPath: 'src/features/budget/useSmartBudget.ts',
                content: `export const key = (y: number, m: number) => new Date(y, m - 1, 1).toISOString().slice(0, 7);`,
            }, {
                relPath: 'src/features/savings/SavingsGoalForm.tsx',
                content: `export const d = new Date('2026-05-01');`,
            }]);
            expect(bad.violations.filter(v => v.rule === 'DATE_UTC_SLICE_CALENDAR')).toHaveLength(2);

            const good = auditFinancialMath([{
                relPath: 'src/features/budget/useSmartBudget.ts',
                content: `export const key = (y: number, m: number) => \`\${y}-\${String(m).padStart(2, '0')}\`;`,
            }]);
            expect(good.violations.some(v => v.rule === 'DATE_UTC_SLICE_CALENDAR')).toBe(false);
        });

        it('DATE_SETMONTH_WITHOUT_CLAMP flags .setMonth() without daysInMonth/Math.min clamp', () => {
            const bad = auditFinancialMath([{
                relPath: 'src/features/recurring/recurringFormUtils.ts',
                content: `export const next = (d: Date) => { const c = new Date(d); c.setMonth(c.getMonth() + 1); return c; };`,
            }]);
            expect(bad.violations.some(v => v.rule === 'DATE_SETMONTH_WITHOUT_CLAMP')).toBe(true);

            const good = auditFinancialMath([{
                relPath: 'src/features/recurring/recurringFormUtils.ts',
                content: `export const next = (d: Date, day: number) => { const c = new Date(d); c.setMonth(c.getMonth() + 1); const maxD = Math.min(day, daysInMonth); return c; };`,
            }]);
            expect(good.violations.some(v => v.rule === 'DATE_SETMONTH_WITHOUT_CLAMP')).toBe(false);
        });

        it('FIN_SUM_WITHOUT_CURRENCY_CONVERSION flags summing .amount into displayCurrency without convertCurrency', () => {
            const bad = auditFinancialMath([{
                relPath: 'src/features/counterparties/CounterpartyDetailModal.tsx',
                content: `
                    export function Total({ items, displayCurrency }: any) {
                        const total = items.reduce((s: number, i: any) => s + i.amount, 0);
                        return formatMoney(total, displayCurrency);
                    }
                `,
            }]);
            expect(bad.violations.some(v => v.rule === 'FIN_SUM_WITHOUT_CURRENCY_CONVERSION')).toBe(true);

            const good = auditFinancialMath([{
                relPath: 'src/features/counterparties/CounterpartyDetailModal.tsx',
                content: `
                    export function Total({ items, displayCurrency, convertCurrency }: any) {
                        const total = items.reduce((s: number, i: any) => s + convertCurrency(i.amount, i.currency, displayCurrency), 0);
                        return formatMoney(total, displayCurrency);
                    }
                `,
            }]);
            expect(good.violations.some(v => v.rule === 'FIN_SUM_WITHOUT_CURRENCY_CONVERSION')).toBe(false);
        });
    });
});
