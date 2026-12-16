import { describe, it, expect } from 'vitest';
import { auditUiAndI18n } from '../verify-ui-and-i18n-hygiene.mjs';
import { auditUiCraft } from '../verify-ui-craft.mjs';
import { auditAsyncHygiene } from '../verify-async-hygiene.mjs';
import { auditFinancialMath } from '../verify-financial-math.mjs';

describe('AI Yak Harness v7 — Pre-Ads Prevention Gates', () => {
    describe('1. Z-Index Layer Contract (ZINDEX_PAYWALL_BELOW_SHEET & ZINDEX_OVERLAY_BELOW_NAV)', () => {
        const profile = {
            overrides: {
                uiHygiene: {
                    sheetComponent: 'SpringSheet',
                    sheetMinZIndex: 10000,
                    modalPaths: ['src/features/'],
                    zIndexLayers: {
                        bottomNav: 9000,
                        sheet: 10000,
                        fullscreenOverlay: 10500,
                        paywall: 11500,
                        paywallPatterns: ['Paywall.*\\.tsx$', 'Trial.*Modal\\.tsx$', 'SoftLock.*\\.tsx$'],
                        excludePaths: ['src/shared/ui/modals/desktop/'],
                    },
                },
            },
            baseline: { uiAndI18n: [] },
        };

        it('flags paywall overlay with z-[9999] below paywall layer', () => {
            const res = auditUiAndI18n([
                {
                    relPath: 'src/features/settings/premium/PremiumPaywallModal.tsx',
                    content: '<div className="fixed inset-0 z-[9999]">Paywall</div>',
                },
            ], { profile });
            expect(res.violations.some(v => v.rule === 'ZINDEX_PAYWALL_BELOW_SHEET')).toBe(true);
        });

        it('flags paywall SpringSheet without elevated zIndex prop', () => {
            const res = auditUiAndI18n([
                {
                    relPath: 'src/features/settings/premium/ContextualPaywallModal.tsx',
                    content: '<SpringSheet isOpen={isOpen} onClose={onClose}>Content</SpringSheet>',
                },
            ], { profile });
            expect(res.violations.some(v => v.rule === 'ZINDEX_PAYWALL_BELOW_SHEET')).toBe(true);
        });

        it('passes paywall with z-[11500] or SpringSheet zIndex={11500}', () => {
            const res = auditUiAndI18n([
                {
                    relPath: 'src/features/settings/premium/PremiumPaywallModal.tsx',
                    content: '<div className="fixed inset-0 z-[11500]">Paywall</div>',
                },
                {
                    relPath: 'src/features/settings/premium/ContextualPaywallModal.tsx',
                    content: '<SpringSheet isOpen={isOpen} onClose={onClose} zIndex={11500}>Content</SpringSheet>',
                },
            ], { profile });
            expect(res.violations).toHaveLength(0);
        });

        it('flags fullscreen fixed inset-0 overlay below bottomNav (z-[2000] and Tailwind v4 z-9999)', () => {
            const res = auditUiAndI18n([
                {
                    relPath: 'src/shared/ui/modals/managers/AnalyticsModals.tsx',
                    content: '<div className="fixed inset-0 z-[2000] bg-black">Chart</div>',
                },
                {
                    relPath: 'src/features/savings/SavingsModal.tsx',
                    content: '<div className="fixed inset-0 z-9999 bg-black/50">Modal</div>',
                },
            ], { profile });
            const overlayViolations = res.violations.filter(v => v.rule === 'ZINDEX_OVERLAY_BELOW_NAV');
            expect(overlayViolations).toHaveLength(2);
        });

        it('ignores small positioned elements without fixed+inset-0 and respects excludePaths', () => {
            const res = auditUiAndI18n([
                {
                    relPath: 'src/features/home/Card.tsx',
                    content: '<div className="relative z-10"><span style={{ zIndex: 1 }}>Badge</span></div>',
                },
                {
                    relPath: 'src/shared/ui/modals/desktop/DesktopModal.tsx',
                    content: '<div className="fixed inset-0 z-50">Desktop only</div>',
                },
            ], { profile });
            expect(res.violations).toHaveLength(0);
        });
    });

    describe('2. TMA Environment Detection Guard & Forbidden Patterns', () => {
        const profile = {
            overrides: {
                tmaEnvGuard: {
                    allowedFiles: ['src/utils/telegram.ts'],
                    patterns: [
                        'window\\.Telegram\\??\\.WebApp\\??\\.openInvoice',
                        'window\\.Telegram\\??\\.WebApp\\??\\.platform',
                    ],
                },
                forbiddenPatterns: [
                    {
                        id: 'LEGACY_BOT_HANDLE',
                        pattern: 'yakmoney_bot',
                        paths: ['src/', 'public/locales/', 'supabase/functions/'],
                        extensions: ['.ts', '.tsx', '.json'],
                        message: 'Используйте @yak_finbot вместо @yakmoney_bot.',
                    },
                    {
                        id: 'LEGACY_APP_DEEPLINK',
                        pattern: '/app\\?startapp=',
                        allowIfMatches: 't\\.me/tribute/app\\?startapp=',
                        paths: ['src/', 'public/locales/', 'supabase/functions/'],
                        extensions: ['.ts', '.tsx', '.json'],
                        message: 'Используйте /yak?startapp= вместо /app?startapp=.',
                    },
                ],
            },
            baseline: { uiCraft: [] },
        };

        it('flags direct Telegram.WebApp.openInvoice / platform checks outside allowedFiles', () => {
            const res = auditUiCraft([
                {
                    relPath: 'src/features/settings/premium/telegramInvoiceLauncher.ts',
                    content: 'export const ok = () => Boolean(window.Telegram?.WebApp?.openInvoice);',
                },
                {
                    relPath: 'src/features/auth/components/GoogleOneTapPrompt.tsx',
                    content: 'const isTg = Boolean(window.Telegram?.WebApp?.platform);',
                },
                {
                    relPath: 'src/utils/telegram.ts',
                    content: 'export const isTMA = () => Boolean(window.Telegram?.WebApp?.platform && window.Telegram?.WebApp?.initData);',
                },
            ], profile);
            const tmaViolations = res.violations.filter(v => v.rule === 'TMA_DIRECT_WEBAPP_CHECK');
            expect(tmaViolations).toHaveLength(2);
            expect(tmaViolations.some(v => v.file === 'src/utils/telegram.ts')).toBe(false);
        });

        it('ignores Telegram.WebApp mentions in comments', () => {
            const res = auditUiCraft([
                {
                    relPath: 'src/features/auth/foo.ts',
                    content: '// Note: window.Telegram?.WebApp?.platform is "unknown" in browsers\nexport const x = 1;',
                },
            ], profile);
            expect(res.violations).toHaveLength(0);
        });

        it('flags forbidden patterns in JSON locales and respects allowIfMatches', () => {
            const res = auditUiCraft([
                {
                    relPath: 'public/locales/ru/auth.json',
                    content: '{"share": "https://t.me/yakmoney_bot"}',
                },
                {
                    relPath: 'src/features/settings/TributeLink.tsx',
                    content: 'const url = "https://t.me/tribute/app?startapp=dDiO";',
                },
            ], profile);
            expect(res.violations).toHaveLength(1);
            expect(res.violations[0].rule).toBe('FORBIDDEN_PATTERN');
            expect(res.violations[0].file).toBe('public/locales/ru/auth.json');
        });
    });

    describe('3. Async Loading State Without Finally (LOADING_STATE_NO_FINALLY)', () => {
        it('flags async handler setting setIsSaving(true) without finally { setIsSaving(false) }', () => {
            const res = auditAsyncHygiene([
                {
                    relPath: 'src/features/onboarding/steps/CategorySelectionSlide.tsx',
                    content: `
                        const handleContinue = async () => {
                            setIsSaving(true);
                            try {
                                await saveCategories();
                                onNext();
                            } catch (e) {
                                setIsSaving(false);
                            }
                        };
                    `,
                },
            ]);
            expect(res.violations.some(v => v.rule === 'LOADING_STATE_NO_FINALLY')).toBe(true);
        });

        it('passes when matching setter is reset in finally and handles comments with braces/quotes', () => {
            const res = auditAsyncHygiene([
                {
                    relPath: 'src/features/onboarding/steps/CategorySelectionSlide.tsx',
                    content: `
                        const handleContinue = async () => {
                            // don't forget { this comment }
                            setIsSaving(true);
                            try {
                                await saveCategories();
                                onNext();
                            } finally {
                                setIsSaving(false);
                            }
                        };
                    `,
                },
            ]);
            expect(res.violations).toHaveLength(0);
        });

        it('supports @harness-ignore: loading-finally', () => {
            const res = auditAsyncHygiene([
                {
                    relPath: 'src/features/onboarding/steps/Safe.tsx',
                    content: `
                        // @harness-ignore: loading-finally (intentional redirect)
                        const go = async () => { setIsSubmitting(true); await redirect(); };
                    `,
                },
            ]);
            expect(res.violations).toHaveLength(0);
        });
    });

    describe('4. Chart Division-by-Zero Guard (CHART_UNGUARDED_DIV_BY_ZERO)', () => {
        it('flags GoldenPathChartRenderer pattern where Math.max has no positive constant floor', () => {
            const res = auditFinancialMath([
                {
                    relPath: 'src/features/analytics/components/GoldenPathChartRenderer.tsx',
                    content: `
                        const maxVal = Math.max(budgetLimit, incomeTotal, ...chartData.map(d => d.actual)) * 1.1;
                        const getY = (val: number) => innerHeight - (val / maxVal) * innerHeight;
                    `,
                },
            ]);
            expect(res.violations.some(v => v.rule === 'CHART_UNGUARDED_DIV_BY_ZERO')).toBe(true);
        });

        it('passes when Math.max has a positive constant floor (even with nested parens)', () => {
            const res = auditFinancialMath([
                {
                    relPath: 'src/features/analytics/components/GoldenPathChartRenderer.tsx',
                    content: `
                        const maxVal = Math.max(budgetLimit, incomeTotal, ...chartData.map(d => d.actual), 100) * 1.1;
                        const getY = (val: number) => innerHeight - (val / maxVal) * innerHeight;
                    `,
                },
            ]);
            expect(res.violations).toHaveLength(0);
        });

        it('passes when divisor itself is guarded with > 0 or || 1', () => {
            const res = auditFinancialMath([
                {
                    relPath: 'src/features/analytics/components/SafeChart.tsx',
                    content: `
                        const ratio = maxVal > 0 ? val / maxVal : 0;
                    `,
                },
            ]);
            expect(res.violations).toHaveLength(0);
        });
    });
});
