import { describe, expect, it } from 'vitest';
import { auditBundleAssets } from '../verify-bundle-budget.mjs';

describe('verify-bundle-budget (AI Yak Harness v6)', () => {
    it('passes when chunks and totals stay within budget', () => {
        const { violations } = auditBundleAssets(
            [
                { name: 'index-abc.js', bytes: 400 * 1024 },
                { name: 'vendor-def.js', bytes: 600 * 1024 },
                { name: 'index-abc.css', bytes: 120 * 1024 },
            ],
            { maxChunkKb: 800, maxTotalJsKb: 1200, maxCssKb: 200 }
        );
        expect(violations).toHaveLength(0);
    });

    it('flags oversized chunk, total JS, and total CSS', () => {
        const { violations } = auditBundleAssets(
            [
                { name: 'huge-chunk.js', bytes: 1000 * 1024 },
                { name: 'styles.css', bytes: 300 * 1024 },
            ],
            { maxChunkKb: 500, maxTotalJsKb: 900, maxCssKb: 200 }
        );
        expect(violations.map(v => v.rule)).toEqual([
            'BUNDLE_CHUNK_TOO_LARGE',
            'BUNDLE_TOTAL_JS_EXCEEDED',
            'BUNDLE_TOTAL_CSS_EXCEEDED',
        ]);
    });
});
