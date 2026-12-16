import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { computeHealthScore, probeRepository } from '../harness-probe.mjs';

describe('harness-probe v5 (universal zero-setup repo scanner)', () => {
    it('normalizes health score strictly over non-skipped gates and avoids NaN on 0 applicable', () => {
        expect(computeHealthScore([{ ok: true, skipped: true, violations: [] }])).toBe(100);
        expect(
            computeHealthScore([
                { ok: true, skipped: false, violations: [] },
                { ok: false, skipped: false, violations: [{ rule: 'X' }] },
                { ok: true, skipped: true, violations: [] },
            ])
        ).toBe(50);
    });

    it('runs cleanly on an arbitrary minimal repository without .harness/repo-profile.json and writes nothing to disk', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yak-probe-test-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'mini-app', dependencies: { react: '^19.0.0' } }));
            fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'src', 'App.tsx'), 'export function App() { return <div>Hello</div>; }\n');

            const report = await probeRepository({ rootDir: tmpDir });
            expect(report.profileSource).toBe('in-memory');
            expect(report.healthScore).toBe(100);
            expect(report.totalViolations).toBe(0);
            // Must NOT create `.harness/` on disk during probe
            expect(fs.existsSync(path.join(tmpDir, '.harness'))).toBe(false);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
