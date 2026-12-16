import { describe, it, expect } from 'vitest';
import {
    checkE2eSpecQuality,
    checkUnitTestQuality,
} from '../verify-test-quality.mjs';

describe('verify-test-quality gate', () => {
    describe('checkE2eSpecQuality', () => {
        it('flags direct @playwright/test test import bypassing strictTest fixture', () => {
            const badSpec = `
                import { test, expect } from '@playwright/test';
                test('opens page', async ({ page }) => {
                    await page.goto('/');
                });
            `;
            const violations = checkE2eSpecQuality(badSpec, 'e2e/01-sample.spec.ts');
            expect(violations.some((v) => v.rule === 'STRICT_FIXTURE_REQUIRED')).toBe(true);
        });

        it('passes when importing test and expect from strictTest fixture', () => {
            const goodSpec = `
                import { test, expect } from './fixtures/strictTest';
                test('opens page', async ({ page }) => {
                    await page.goto('/');
                    await expect(page.locator('h1')).toBeVisible();
                });
            `;
            const violations = checkE2eSpecQuality(goodSpec, 'e2e/01-sample.spec.ts');
            expect(violations).toEqual([]);
        });

        it('flags silent .catch(() => false) UI swallowing in E2E specs', () => {
            const badSpec = `
                import { test, expect } from './fixtures/strictTest';
                test('silently skips missing element', async ({ page }) => {
                    if (await page.locator('button').isVisible().catch(() => false)) {
                        await page.locator('button').click();
                    }
                });
            `;
            const violations = checkE2eSpecQuality(badSpec, 'e2e/01-sample.spec.ts');
            expect(violations.some((v) => v.rule === 'NO_SILENT_CATCH')).toBe(true);
        });

        it('flags .only or unannotated .skip in E2E specs', () => {
            const focusedCall = 'test' + '.only';
            const badSpec = `
                import { test, expect } from './fixtures/strictTest';
                ${focusedCall}('focused test', async ({ page }) => {
                    await expect(page.locator('h1')).toBeVisible();
                });
            `;
            const violations = checkE2eSpecQuality(badSpec, 'e2e/01-sample.spec.ts');
            expect(violations.some((v) => v.rule === 'NO_ONLY_OR_SKIP')).toBe(true);
        });
    });

    describe('checkUnitTestQuality', () => {
        it('flags .only, .skip, tautology assertions, and mock-testid assertions', () => {
            const skipCall = 'it' + '.skip';
            const onlyCall = 'it' + '.only';
            const tautologyCall = 'expect(' + 'true).toBe(true)';
            const mockId = 'sidebar-' + 'mock';
            const badUnit = `
                import { describe, it, expect } from 'vitest';
                describe('broken suite', () => {
                    ${skipCall}('skipped test', () => {
                        ${tautologyCall};
                    });
                    ${onlyCall}('checks mock element', () => {
                        expect(screen.getByTestId('${mockId}')).toBeTruthy();
                    });
                });
            `;
            const violations = checkUnitTestQuality(badUnit, 'src/components/__tests__/bad.test.tsx');
            expect(violations.some((v) => v.rule === 'NO_ONLY_OR_SKIP')).toBe(true);
            expect(violations.some((v) => v.rule === 'NO_TAUTOLOGY_ASSERTION')).toBe(true);
            expect(violations.some((v) => v.rule === 'NO_MOCK_ASSERTION')).toBe(true);
        });

        it('flags test file with zero assertions', () => {
            const emptyTest = `
                import { describe, it } from 'vitest';
                describe('no assertions', () => {
                    it('runs without checking anything', () => {
                        const x = 1 + 1;
                    });
                });
            `;
            const violations = checkUnitTestQuality(emptyTest, 'src/utils/__tests__/empty.test.ts');
            expect(violations.some((v) => v.rule === 'ASSERTION_REQUIRED')).toBe(true);
        });

        it('passes clean unit test with real assertions', () => {
            const goodUnit = `
                import { describe, it, expect } from 'vitest';
                describe('math', () => {
                    it('adds numbers', () => {
                        expect(2 + 2).toBe(4);
                    });
                });
            `;
            const violations = checkUnitTestQuality(goodUnit, 'src/utils/__tests__/math.test.ts');
            expect(violations).toEqual([]);
        });
    });
});
