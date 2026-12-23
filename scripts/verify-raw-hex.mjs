#!/usr/bin/env node
/**
 * scripts/verify-raw-hex.mjs
 *
 * Universal Hard Gate preventing raw hex Tailwind utility classes:
 *   1. ZERO TOLERANCE (in new/regressed files): Any raw hex class matching an existing
 *      CSS custom property token (`--color-*: #HEX;`) discovered in project CSS files.
 *   2. RATCHET: Any NEW raw hex Tailwind class (`bg-[#...]`, `text-[#...]`, etc.) in `src/`.
 *
 * Usage:
 *   node scripts/verify-raw-hex.mjs
 *   node scripts/verify-raw-hex.mjs --update-baseline
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'src');
const BASELINE_PATH = path.join(ROOT, '.raw-hex-baseline.json');

const CANDIDATE_CSS_PATHS = [
  'src/app.css',
  'src/index.css',
  'src/globals.css',
  'src/styles/globals.css',
  'app/globals.css',
];

const RAW_HEX_UTILITY_RE =
  /\b(?:[a-z0-9-]+:)*(?:bg|border|border-[tblrxy]|divide|ring|ring-offset|outline|text|fill|stroke|from|via|to|placeholder)-\[(#[0-9a-fA-F]{3,8})\]/g;

function loadCssColorTokens() {
  const map = new Map();
  const loadedFiles = [];
  for (const relCss of CANDIDATE_CSS_PATHS) {
    const absCss = path.join(ROOT, relCss);
    if (!fs.existsSync(absCss)) continue;
    loadedFiles.push(relCss);
    const css = fs.readFileSync(absCss, 'utf8');
    const re = /--color-([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8})/g;
    let m;
    while ((m = re.exec(css)) !== null) {
      const tokenName = m[1];
      const hex = m[2].toUpperCase();
      if (!map.has(hex)) map.set(hex, []);
      if (!map.get(hex).includes(tokenName)) map.get(hex).push(tokenName);
    }
  }
  return { map, loadedFiles };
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

function scan(cssTokens) {
  const counts = {};
  const tokenAliases = [];
  let total = 0;

  for (const file of walk(SRC_DIR)) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    let fileCount = 0;

    lines.forEach((line, idx) => {
      RAW_HEX_UTILITY_RE.lastIndex = 0;
      let m;
      while ((m = RAW_HEX_UTILITY_RE.exec(line)) !== null) {
        const hex = m[1].toUpperCase();
        fileCount++;
        total++;
        const aliases = cssTokens.get(hex);
        if (aliases) {
          tokenAliases.push({ file: rel, line: idx + 1, raw: m[0], hex, aliases });
        }
      }
    });

    if (fileCount > 0) counts[rel] = fileCount;
  }

  return { total, counts, tokenAliases };
}

const { map: cssTokens, loadedFiles } = loadCssColorTokens();
const { total, counts, tokenAliases } = scan(cssTokens);

if (process.argv.includes('--update-baseline')) {
  fs.writeFileSync(BASELINE_PATH, JSON.stringify({ total, counts }, null, 2) + '\n', 'utf8');
  console.log(
    `✅ [Raw Hex Gate] Baseline updated: ${total} legacy occurrences across ${Object.keys(counts).length} files (${tokenAliases.length} alias matches in src/).`
  );
  process.exit(0);
}

let baselineTotal = 0;
let baselineCounts = {};
if (fs.existsSync(BASELINE_PATH)) {
  const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  baselineTotal = Number(parsed.total || 0);
  baselineCounts = parsed.counts || {};
}

const regressions = [];
for (const [file, count] of Object.entries(counts)) {
  const prev = baselineCounts[file] || 0;
  if (count > prev) {
    regressions.push({ file, prev, count });
  }
}

const regressedFiles = new Set(regressions.map((r) => r.file));
const newAliases = tokenAliases.filter((a) => regressedFiles.has(a.file));

if (regressions.length > 0) {
  console.error('\n🛑 [Raw Hex Gate] Обнаружены новые сырые hex-классы в src/:');
  for (const r of regressions) {
    console.error(`   ❌ ${r.file}: ${r.prev} -> ${r.count}`);
  }
  if (newAliases.length > 0) {
    const cssLabel = loadedFiles.length ? loadedFiles.join(', ') : 'CSS tokens';
    console.error(`\n⚠️  Часть из них дублирует существующие CSS-токены из ${cssLabel}:`);
    for (const a of newAliases.slice(0, 15)) {
      console.error(`   - ${a.file}:${a.line}  ${a.raw}  -> используйте токен: ${a.aliases.join(' / ')}`);
    }
  }
  console.error('\nИспользуйте CSS-токены проекта вместо сырых hex-значений.\n');
  process.exit(1);
}

console.log(
  `🛡️ [Raw Hex Gate] 0 новых нарушений (legacy baseline: ${baselineTotal}, сейчас: ${total}, совпадений с CSS-токенами: ${tokenAliases.length}).`
);
