import { describe, expect, it } from 'vitest';
import { auditAsyncHygiene } from '../verify-async-hygiene.mjs';

describe('verify-async-hygiene (AI Yak Harness v6)', () => {
    it('flags async useEffect calling setState without cancellation guard & cleanup', () => {
        const { violations } = auditAsyncHygiene([
            {
                relPath: 'src/features/demo/BadComp.tsx',
                content: `
                    useEffect(() => {
                        (async () => {
                            const data = await fetchItems();
                            setItems(data);
                        })();
                    }, []);
                `,
            },
            {
                relPath: 'src/features/demo/GoodComp.tsx',
                content: `
                    useEffect(() => {
                        let cancelled = false;
                        (async () => {
                            const data = await fetchItems();
                            if (!cancelled) setItems(data);
                        })();
                        return () => { cancelled = true; };
                    }, []);
                `,
            },
        ]);
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('EFFECT_ASYNC_UNSAFE_SETSTATE');
        expect(violations[0].file).toContain('BadComp.tsx');
    });

    it('flags standalone .then() without .catch() in core services, allows returned or caught promises', () => {
        const { violations } = auditAsyncHygiene([
            {
                relPath: 'src/core/services/sync.ts',
                content: `
                    doSync().then(() => markDone());
                    doSafe().then(() => ok()).catch(handleErr);
                    return doReturn().then(x => x);
                `,
            },
        ]);
        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('FLOATING_PROMISE_UNCAUGHT');
    });
});
