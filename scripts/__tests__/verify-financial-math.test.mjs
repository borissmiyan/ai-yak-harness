import { describe, expect, it } from 'vitest';
import { auditFinancialMath } from '../verify-financial-math.mjs';

describe('verify-financial-math (AI Yak Harness v6.5)', () => {
    it('flags unguarded division by rate and parseFloat without fallback', () => {
        const { violations } = auditFinancialMath([
            {
                relPath: 'src/core/services/currency.ts',
                content: `
                    export function badConvert(amount: number, rate: number, raw: string) {
                        const usd = amount / rate;
                        const parsed = parseFloat(raw);
                        return usd + parsed;
                    }
                `,
            },
        ]);
        expect(violations.map(v => v.rule).sort()).toEqual([
            'FIN_PARSEFLOAT_NO_FALLBACK',
            'FIN_UNGUARDED_DIV_BY_RATE',
        ]);
    });

    it('allows guarded division within 10 lines, comments, toFixed rounding, and boolean checks', () => {
        const { violations } = auditFinancialMath([
            {
                relPath: 'src/core/services/currency.ts',
                content: `
                    // total recurring expenses / rate
                    export function safeConvert(amount: number, rawRate: number, raw: string) {
                        const fromRate = rawRate || 1;
                        const a = 1;
                        const b = 2;
                        const c = 3;
                        const usd = amount / fromRate;
                        const rounded = parseFloat(usd.toFixed(2));
                        if (parseFloat(raw) <= 0) return 0;
                        const parsed = parseFloat(raw) || 0;
                        return rounded + parsed + a + b + c;
                    }
                `,
            },
        ]);
        expect(violations).toHaveLength(0);
    });
});
