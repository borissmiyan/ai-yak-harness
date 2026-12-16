import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { inspectTargetRepo, resolveInstallOptions } from '../harness/installer-doctor.mjs';
import { installOrUpdateProject } from '../../setup.mjs';

describe('AI Yak Harness Installer Doctor & Setup', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yak-harness-doc-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('detects fresh greenfield repo without eslint/husky/vitest and warns safely', () => {
        fs.writeFileSync(
            path.join(tmpDir, 'package.json'),
            JSON.stringify({ name: 'fresh-app', type: 'module', dependencies: { react: '^19.0.0' } })
        );
        fs.mkdirSync(path.join(tmpDir, 'src'));
        fs.writeFileSync(path.join(tmpDir, 'src', 'App.tsx'), 'export const App = () => null;\n');

        const report = inspectTargetRepo(tmpDir);
        expect(report.isBrownfield).toBe(false);
        expect(report.sourceCount).toBe(1);
        expect(report.missingOptional.map((m) => m.pkg)).toContain('husky');
        expect(report.warnings.some((w) => w.includes('Husky'))).toBe(true);
        expect(report.warnings.some((w) => w.includes('ESLint'))).toBe(true);
    });

    it('detects large brownfield repo (>=20 src files) and defaults to safe hook mode', async () => {
        fs.writeFileSync(
            path.join(tmpDir, 'package.json'),
            JSON.stringify({ name: 'big-app', devDependencies: { typescript: '^5.0.0', vitest: '^3.0.0' } })
        );
        fs.mkdirSync(path.join(tmpDir, 'src'));
        for (let i = 0; i < 22; i++) {
            fs.writeFileSync(path.join(tmpDir, 'src', `mod${i}.ts`), `export const x${i} = ${i};\n`);
        }

        const report = inspectTargetRepo(tmpDir);
        expect(report.isBrownfield).toBe(true);
        expect(report.warnings.some((w) => w.includes('крупная кодовая база'))).toBe(true);

        const opts = await resolveInstallOptions(report, { yes: true });
        expect(opts.hookMode).toBe('safe');
        expect(opts.installE2e).toBe(false);
    });

    it('updates package.json safely without adding prepare:husky or eslint when missing and preserves custom CONTEXT.md', async () => {
        fs.writeFileSync(
            path.join(tmpDir, 'package.json'),
            JSON.stringify({ name: 'site', type: 'module', dependencies: { react: '^19.0.0' }, devDependencies: { typescript: '^5.0.0' } })
        );
        fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, '.planning', 'CONTEXT.md'), '# Custom Context\n');

        const ok = await installOrUpdateProject(tmpDir, { yes: true });
        expect(ok).toBe(true);

        const updatedPkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf-8'));
        expect(updatedPkg.scripts.prepare).toBeUndefined();
        expect(updatedPkg.scripts.check).toBe('tsc --noEmit');
        expect(updatedPkg['lint-staged']).toBeUndefined();
        expect(updatedPkg.scripts['check:harness']).toBe('node scripts/harness-run.mjs');
        expect(fs.readFileSync(path.join(tmpDir, '.planning', 'CONTEXT.md'), 'utf-8')).toBe('# Custom Context\n');
    });
});
