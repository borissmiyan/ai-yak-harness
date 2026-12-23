#!/usr/bin/env node
/**
 * scripts/verify-layout-tokens.mjs
 *
 * Profile-driven Hard Gate enforcing project geometry & typography tokens.
 * Configured via `.harness/repo-profile.json` -> `overrides.designTokens`:
 *   {
 *     "maxRadiusPx": 24,
 *     "banArbitraryRadius": true,
 *     "bannedFontSizesPx": [7, 9, 12, 14, 15, 17],
 *     "bannedHeightsPx": [44, 50, 54, 56],
 *     "allowedHeightsHint": "48 / 52 / 60px"
 *   }
 *
 * When `overrides.designTokens` is absent, exits cleanly (opt-in, zero noise).
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const PROFILE_PATH = path.join(ROOT, '.harness', 'repo-profile.json');
const SRC_DIR = path.join(ROOT, 'src');

function loadDesignTokensConfig() {
  if (!fs.existsSync(PROFILE_PATH)) return null;
  const profile = JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));
  return profile?.overrides?.designTokens || null;
}

function buildChecks(cfg) {
  const checks = [];
  if (cfg.banArbitraryRadius) {
    const maxHint = cfg.maxRadiusPx ? ` (макс. ${cfg.maxRadiusPx}px)` : '';
    checks.push({
      name: `Нестандартный corner radius${maxHint}`,
      re: /\brounded-(?:[tblr]{1,2}-)?\[\d+px\]/g,
      hint: 'Используйте стандартные токены скругления проекта (rounded-xl / rounded-2xl / rounded-3xl / rounded-full).',
    });
  }
  if (Array.isArray(cfg.bannedFontSizesPx) && cfg.bannedFontSizesPx.length > 0) {
    const group = cfg.bannedFontSizesPx.map(Number).filter(Number.isFinite).join('|');
    if (group) {
      checks.push({
        name: 'Нестандартный размер шрифта',
        re: new RegExp(`\\btext-\\[(?:${group})px\\]`, 'g'),
        hint: 'Используйте типографическую шкалу проекта (text-xs / text-sm / text-base / text-lg).',
      });
    }
  }
  if (Array.isArray(cfg.bannedHeightsPx) && cfg.bannedHeightsPx.length > 0) {
    const group = cfg.bannedHeightsPx.map(Number).filter(Number.isFinite).join('|');
    if (group) {
      checks.push({
        name: 'Нестандартная высота интерактивного элемента',
        re: new RegExp(`\\b(?:min-)?h-\\[(?:${group})px\\]`, 'g'),
        hint: cfg.allowedHeightsHint
          ? `Используйте стандартные высоты: ${cfg.allowedHeightsHint}.`
          : 'Используйте утверждённые высоты интерактивных элементов проекта.',
      });
    }
  }
  return checks;
}

function walk(dir) {
  let out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walk(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const cfg = loadDesignTokensConfig();
if (!cfg) {
  console.log('ℹ️ [Layout Tokens Gate] overrides.designTokens не задан в .harness/repo-profile.json — пропуск.');
  process.exit(0);
}

const checks = buildChecks(cfg);
if (checks.length === 0) {
  console.log('ℹ️ [Layout Tokens Gate] Нет активных правил в overrides.designTokens — пропуск.');
  process.exit(0);
}

const violations = [];
for (const file of walk(SRC_DIR)) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, idx) => {
    for (const check of checks) {
      check.re.lastIndex = 0;
      const m = line.match(check.re);
      if (m) {
        violations.push({ file: rel, line: idx + 1, match: m.join(', '), name: check.name, hint: check.hint });
      }
    }
  });
}

if (violations.length > 0) {
  console.error(`\n🛑 [Layout Tokens Gate] Найдено нарушений: ${violations.length}`);
  for (const v of violations.slice(0, 30)) {
    console.error(`   ❌ ${v.file}:${v.line} — ${v.name}: ${v.match}`);
  }
  if (violations.length > 30) console.error(`   ... и ещё ${violations.length - 30}`);
  process.exit(1);
}

console.log(`🛡️ [Layout Tokens Gate] 0 нарушений (${checks.length} правил).`);
