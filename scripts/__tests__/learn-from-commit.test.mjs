import { describe, expect, it } from 'vitest';
import { synthesizeRuleFromDiff } from '../harness/learn-from-commit.mjs';
import { verifyLearnedFixtures } from '../harness-learn.mjs';

describe('learn-from-commit (AI Yak Harness v6)', () => {
    it('synthesizes a valid learned rule whose mustFail/mustPass fixtures pass verification', () => {
        const diffText = [
            'diff --git a/src/core/api.ts b/src/core/api.ts',
            '--- a/src/core/api.ts',
            '+++ b/src/core/api.ts',
            '@@ -10,1 +10,1 @@',
            '-return new Response(JSON.stringify({ error: err.message }), { status: 500 });',
            '+return new Response(JSON.stringify({ error: "internal_error" }), { status: 500 });',
        ].join('\n');

        const res = synthesizeRuleFromDiff({
            sha: 'abc12345def',
            subject: 'fix raw error leak',
            diffText,
        });
        expect(res.ok).toBe(true);
        expect(res.rule.source).toBe('commit:abc12345');
        expect(res.rule.paths).toEqual(['src/core/']);

        const check = verifyLearnedFixtures({ version: '2.0', rules: [res.rule] });
        expect(check.ok).toBe(true);
    });
});
