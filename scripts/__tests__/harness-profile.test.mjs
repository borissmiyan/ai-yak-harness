import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import {
    isSafeRegexPattern,
    compileSafeRegex,
} from '../harness/profile-loader.mjs';
import {
    scanRepositoryProfile,
    mergeProfileNonDestructive,
    checkProfileDrift,
} from '../harness-profile.mjs';

function makeTempRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yak-harness-test-'));
    fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
            dependencies: {
                react: '^19.0.0',
                zustand: '^5.0.0',
                dexie: '^4.0.0',
                '@supabase/supabase-js': '^2.0.0',
            },
        })
    );
    fs.mkdirSync(path.join(dir, 'src/core/store'), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'src/core/store/authStore.ts'),
        `import { create } from 'zustand';
         export const useAuthStore = create(() => ({
           isMfaChallengeRequired: false,
           logout: async () => { await supabase.auth.signOut(); }
         }));`
    );
    fs.mkdirSync(path.join(dir, 'supabase/functions/_shared'), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'supabase/functions/_shared/auth.ts'),
        `export async function resolveAuthenticatedUserId() { return 'u1'; }
         export async function isMfaAal2Satisfied() { return true; }
         export function resolveTelegramBotToken() { return 'tok'; }`
    );
    fs.mkdirSync(path.join(dir, 'supabase/functions/delete-account'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'supabase/functions/delete-account/index.ts'), 'export {};');
    fs.mkdirSync(path.join(dir, 'supabase/migrations'), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'supabase/migrations/20260101000000_init.sql'),
        'CREATE TABLE public.accounts (id uuid, user_id uuid, organization_id uuid);'
    );
    // Excluded temp migrations directory should be ignored
    fs.mkdirSync(path.join(dir, 'supabase/migrations_temp'), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'supabase/migrations_temp/999_junk.sql'),
        'CREATE TABLE public.junk_table (id uuid);'
    );
    return dir;
}

describe('harness-profile & profile-loader (Harness v2)', () => {
    it('rejects ReDoS-prone regex patterns and compiles safe ones', () => {
        expect(isSafeRegexPattern('(a+)+')).toBe(false);
        expect(isSafeRegexPattern('([\\s\\S]*)+')).toBe(false);
        expect(isSafeRegexPattern('auth\\.getUser\\(')).toBe(true);

        const bad = compileSafeRegex('(a+)+');
        expect(bad.regex).toBeNull();
        expect(bad.error).toContain('anti-ReDoS');

        const good = compileSafeRegex('auth\\.getUser\\(');
        expect(good.regex).toBeInstanceOf(RegExp);
        expect(good.error).toBeNull();
    });

    it('auto-detects stack, auth/MFA helpers, stores, and ignores migrations_temp', () => {
        const repo = makeTempRepo();
        try {
            const detected = scanRepositoryProfile(repo);
            expect(detected.stack.react).toBe(true);
            expect(detected.stack.zustand).toBe(true);
            expect(detected.stack.dexie).toBe(true);
            expect(detected.backend.customAuthHelpers).toContain('resolveAuthenticatedUserId');
            expect(detected.backend.mfaHelpers).toContain('isMfaAal2Satisfied');
            expect(detected.backend.tokenHelpers).toContain('resolveTelegramBotToken');
            expect(detected.backend.functions).toEqual(['delete-account']);
            expect(detected.frontend.stores).toEqual([
                { file: 'src/core/store/authStore.ts', name: 'useAuthStore' },
            ]);
            expect(detected.frontend.mfaFlagName).toBe('isMfaChallengeRequired');
            expect(detected.database.migrationCount).toBe(1);
            expect(detected.database.tablesWithUserId).toEqual(['accounts']);
            expect(detected.database.privacyAxisTables.organization_id).toEqual(['accounts']);
        } finally {
            fs.rmSync(repo, { recursive: true, force: true });
        }
    });

    it('preserves overrides and baseline on non-destructive merge', () => {
        const existing = {
            version: '2.0',
            detected: { stack: { react: false } },
            overrides: { piiTables: ['profiles'], sensitiveFunctions: ['delete-account'] },
            baseline: { backendAuth: ['legacy-fn'] },
        };
        const merged = mergeProfileNonDestructive(existing, { stack: { react: true } });
        expect(merged.detected.stack.react).toBe(true);
        expect(merged.overrides.piiTables).toEqual(['profiles']);
        expect(merged.baseline.backendAuth).toEqual(['legacy-fn']);
    });

    it('detects profile drift when a new unclassified store is added', () => {
        const repo = makeTempRepo();
        try {
            const detected = scanRepositoryProfile(repo);
            const profile = mergeProfileNonDestructive(null, detected);
            fs.mkdirSync(path.join(repo, '.harness'), { recursive: true });
            fs.writeFileSync(path.join(repo, '.harness/repo-profile.json'), JSON.stringify(profile));

            expect(checkProfileDrift(repo).ok).toBe(true);

            // Add a brand-new store
            fs.writeFileSync(
                path.join(repo, 'src/core/store/newFeatureStore.ts'),
                `import { create } from 'zustand';
                 export const useNewFeatureStore = create(() => ({ items: [] }));`
            );
            const drift = checkProfileDrift(repo);
            expect(drift.ok).toBe(false);
            expect(drift.drifts[0]).toContain('useNewFeatureStore');
        } finally {
            fs.rmSync(repo, { recursive: true, force: true });
        }
    });
});
