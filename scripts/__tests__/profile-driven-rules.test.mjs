import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { auditUiAndI18n } from '../verify-ui-and-i18n-hygiene.mjs';

describe('Profile-driven bannedCopyPatterns & rule packs', () => {
    it('flags bannedCopyPatterns configured via overrides.uiHygiene in TSX and locale JSON', () => {
        const profile = {
            overrides: {
                uiHygiene: {
                    bannedCopyPatterns: [
                        {
                            id: 'NO_ABBREV_IZM',
                            pattern: '(?:^|[^\\p{L}])изм\\.',
                            message: 'Используйте полное слово «Изменить».',
                        },
                    ],
                },
            },
            baseline: {},
        };

        const res = auditUiAndI18n(
            [
                { relPath: 'src/features/demo/Row.tsx', content: `export const Row = () => <button>изм.</button>;` },
                { relPath: 'src/features/demo/Ok.tsx', content: `export const Ok = () => <button>Изменить</button>;` },
            ],
            {
                profile,
                localeKeyMap: new Map(),
                localeRawFiles: [
                    { relPath: 'public/locales/ru/common.json', content: `{"edit": "изм."}` },
                ],
            }
        );

        expect(res.violations.map(v => v.file).sort()).toEqual([
            'public/locales/ru/common.json',
            'src/features/demo/Row.tsx',
        ]);
    });

    it('is a clean no-op when bannedCopyPatterns is not configured', () => {
        const res = auditUiAndI18n(
            [{ relPath: 'src/features/demo/Row.tsx', content: `export const Row = () => <button>изм.</button>;` }],
            { profile: { overrides: {}, baseline: {} }, localeKeyMap: new Map() }
        );
        expect(res.violations).toEqual([]);
    });

    it('all templates/rule-packs/*.json parse cleanly and compile valid regexes', () => {
        const dir = path.resolve(process.cwd(), 'templates/rule-packs');
        const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
        expect(files.length).toBeGreaterThanOrEqual(2);
        for (const f of files) {
            const pack = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
            expect(Array.isArray(pack.rules)).toBe(true);
            for (const rule of pack.rules) {
                expect(rule.id).toBeTruthy();
                if (rule.forbiddenRegex) expect(() => new RegExp(rule.forbiddenRegex)).not.toThrow();
                if (rule.requiredRegex) expect(() => new RegExp(rule.requiredRegex)).not.toThrow();
            }
        }
    });
});
