import { describe, expect, it } from 'vitest';
import { auditUiCraft } from '../verify-ui-craft.mjs';

describe('verify-ui-craft mobile fixed vh gate (AI Yak Harness v8)', () => {
    it('flags h-screen / 100vh in mobile feature components while allowing dvh and desktop files', () => {
        const { violations } = auditUiCraft([
            {
                relPath: 'src/features/auth/MobileLogin.tsx',
                content: '<div className="h-screen lg:h-[100dvh]">Login</div>',
            },
            {
                relPath: 'src/features/auth/DesktopLogin.tsx',
                content: '<div className="h-screen">Desktop</div>',
            },
            {
                relPath: 'src/shared/ui/SafeSheet.tsx',
                content: '<div className="h-[100dvh]">Safe</div>',
            },
        ]);

        expect(violations).toHaveLength(1);
        expect(violations[0].rule).toBe('UI_MOBILE_FIXED_VH');
        expect(violations[0].file).toBe('src/features/auth/MobileLogin.tsx');
    });
});
