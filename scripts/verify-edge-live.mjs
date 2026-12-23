#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadRepoProfile, parseCliFlag } from './harness/profile-loader.mjs';

/**
 * Live Edge Function HTTP Contract Smoke (AI Yak Harness v6).
 *
 * Safely verifies deployed Edge Functions without side effects:
 * - Public functions (`overrides.publicEdgeFunctions` or `verify_jwt = false` with
 *   explicit opt-in): sends ONLY read-only `OPTIONS` (CORS preflight, non-5xx).
 * - Protected functions: sends `OPTIONS` AND unauthenticated `POST {}` (8s timeout),
 *   asserting fail-closed `401` or `403` (never `500` or `200` data leak).
 *
 * Explicitly invoked (`npm run check:edge-live`); NOT part of offline `check:harness`.
 */

const PROBE_TIMEOUT_MS = 8000;

export function resolveSupabaseBaseUrl(rootDir, env = process.env) {
    const direct = env.SUPABASE_URL || env.VITE_SUPABASE_URL;
    if (direct && /^https?:\/\//.test(direct)) return direct.replace(/\/+$/, '');

    const envFile = path.join(rootDir, '.env');
    if (fs.existsSync(envFile)) {
        const raw = fs.readFileSync(envFile, 'utf8');
        const m = raw.match(/^(?:VITE_)?SUPABASE_URL\s*=\s*['"]?(https?:\/\/[^\s'"]+)['"]?/m);
        if (m) return m[1].replace(/\/+$/, '');
    }
    return null;
}

export function discoverEdgeFunctions(rootDir) {
    const fnDir = path.join(rootDir, 'supabase', 'functions');
    if (!fs.existsSync(fnDir)) return [];
    return fs.readdirSync(fnDir, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
        .filter(d => fs.existsSync(path.join(fnDir, d.name, 'index.ts')))
        .map(d => d.name)
        .sort();
}

/**
 * Pure contract evaluator over probe results:
 * `{ fnName, isPublic, skipPost, optionsStatus, corsHeader, postStatus, error }[]`.
 */
export function auditLiveEdgeResponses(results) {
    const violations = [];
    for (const r of results) {
        if (r.error) {
            violations.push({
                rule: 'EDGE_LIVE_UNREACHABLE',
                key: `EDGE_LIVE_UNREACHABLE:${r.fnName}`,
                file: `supabase/functions/${r.fnName}/index.ts`,
                message: `Edge Function '${r.fnName}' недоступна или превысила таймаут: ${r.error}`,
            });
            continue;
        }
        if (r.optionsStatus >= 500 || r.optionsStatus === 404) {
            violations.push({
                rule: 'EDGE_LIVE_OPTIONS_FAILED',
                key: `EDGE_LIVE_OPTIONS_FAILED:${r.fnName}`,
                file: `supabase/functions/${r.fnName}/index.ts`,
                message: `Edge Function '${r.fnName}' вернула HTTP ${r.optionsStatus} на OPTIONS (не задеплоена или падает при CORS preflight).`,
            });
        }
        if (!r.isPublic && !r.skipPost && typeof r.postStatus === 'number') {
            if (r.postStatus >= 500) {
                violations.push({
                    rule: 'EDGE_LIVE_500_ON_UNAUTH',
                    key: `EDGE_LIVE_500_ON_UNAUTH:${r.fnName}`,
                    file: `supabase/functions/${r.fnName}/index.ts`,
                    message: `Защищённая Edge Function '${r.fnName}' упала с HTTP ${r.postStatus} на неавторизованном POST вместо 401/403.`,
                });
            } else if (r.postStatus >= 200 && r.postStatus < 300) {
                violations.push({
                    rule: 'EDGE_LIVE_AUTH_BYPASS',
                    key: `EDGE_LIVE_AUTH_BYPASS:${r.fnName}`,
                    file: `supabase/functions/${r.fnName}/index.ts`,
                    message: `Защищённая Edge Function '${r.fnName}' вернула HTTP ${r.postStatus} на неавторизованном POST (возможен обход авторизации!).`,
                });
            }
        }
    }
    return { violations };
}

async function fetchStatusWithTimeout(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        return { status: res.status, corsHeader: res.headers.get('access-control-allow-origin') || '' };
    } finally {
        clearTimeout(timer);
    }
}

export async function auditLiveExternalConfig(rootDir, profile = {}) {
    const violations = [];
    const tgToken = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
    const expectedWebhook = profile?.overrides?.expectedTelegramWebhookPath || 'telegram-bot-webhook';
    if (tgToken) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
            const res = await fetch(`https://api.telegram.org/bot${tgToken}/getWebhookInfo`, { signal: controller.signal });
            clearTimeout(timer);
            const data = await res.json();
            const url = data?.result?.url || '';
            if (!url || !url.includes(expectedWebhook)) {
                violations.push({
                    rule: 'PROD_WEBHOOK_DRIFT',
                    key: `PROD_WEBHOOK_DRIFT:${url || 'empty'}`,
                    file: 'supabase/functions/telegram-bot-webhook/index.ts',
                    message: `Telegram getWebhookInfo указывает на '${url || '(empty)'}' вместо '${expectedWebhook}'.`,
                });
            }
        } catch (err) {
            violations.push({
                rule: 'PROD_WEBHOOK_DRIFT',
                key: 'PROD_WEBHOOK_DRIFT:unreachable',
                file: 'supabase/functions/telegram-bot-webhook/index.ts',
                message: `Ошибка проверки Telegram getWebhookInfo: ${err?.message || String(err)}`,
            });
        }
    }

    const geminiKey = process.env.GEMINI_API_KEY;
    const geminiSharedPath = path.join(rootDir, 'supabase', 'functions', '_shared', 'gemini.ts');
    if (geminiKey && fs.existsSync(geminiSharedPath)) {
        const src = fs.readFileSync(geminiSharedPath, 'utf8');
        const models = [...src.matchAll(/(?:DEFAULT|FALLBACK)_GEMINI_MODEL\s*=\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
        for (const model of models) {
            try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
                const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}`, {
                    headers: { 'x-goog-api-key': geminiKey },
                    signal: controller.signal,
                });
                clearTimeout(timer);
                if (!res.ok) {
                    violations.push({
                        rule: 'PROD_GEMINI_MODEL_DRIFT',
                        key: `PROD_GEMINI_MODEL_DRIFT:${model}`,
                        file: 'supabase/functions/_shared/gemini.ts',
                        message: `Модель '${model}' вернула HTTP ${res.status} в Gemini API.`,
                    });
                }
            } catch (err) {
                violations.push({
                    rule: 'PROD_GEMINI_MODEL_DRIFT',
                    key: `PROD_GEMINI_MODEL_DRIFT:${model}:error`,
                    file: 'supabase/functions/_shared/gemini.ts',
                    message: `Ошибка проверки модели '${model}': ${err?.message || String(err)}`,
                });
            }
        }
    }

    return violations;
}

export async function verifyEdgeLive(options = {}) {
    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath) || {};
    const baseUrl = options.baseUrl || resolveSupabaseBaseUrl(rootDir);

    if (!baseUrl) {
        console.log('🛡️ [Live Edge Smoke v6] SUPABASE_URL не задан — проверка пропущена.');
        return { ok: true, skipped: true, violations: [] };
    }

    const functions = options.functions || discoverEdgeFunctions(rootDir);
    if (functions.length === 0) {
        return { ok: true, skipped: true, violations: [] };
    }

    const publicSet = new Set(profile?.overrides?.publicEdgeFunctions || []);
    const skipPostSet = new Set(profile?.overrides?.edgeLiveSkipPost || []);

    const results = [];
    for (const fnName of functions) {
        const url = `${baseUrl}/functions/v1/${fnName}`;
        const isPublic = publicSet.has(fnName);
        const skipPost = skipPostSet.has(fnName);
        try {
            const opt = await fetchStatusWithTimeout(url, {
                method: 'OPTIONS',
                headers: { Origin: 'https://probe.local', 'Access-Control-Request-Method': 'POST' },
            });
            let postStatus = null;
            if (!isPublic && !skipPost) {
                const post = await fetchStatusWithTimeout(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                });
                postStatus = post.status;
            }
            results.push({ fnName, isPublic, skipPost, optionsStatus: opt.status, corsHeader: opt.corsHeader, postStatus });
        } catch (err) {
            results.push({ fnName, isPublic, skipPost, error: err?.message || String(err) });
        }
    }

    const { violations } = auditLiveEdgeResponses(results);
    if (options.checkConfig) {
        const cfgViolations = await auditLiveExternalConfig(rootDir, profile);
        violations.push(...cfgViolations);
    }
    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error(`🛑 [LIVE EDGE SMOKE v6] НАРУШЕНИЯ HTTP-КОНТРАКТА (${violations.length}):`);
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, checked: results.length };
    }

    console.log(`🛡️ [Live Edge Smoke v6] Проверено ${results.length} Edge Functions (${baseUrl}): 0 нарушений.`);
    return { ok: true, skipped: false, violations: [], checked: results.length };
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    void (async () => {
        const args = process.argv.slice(2);
        const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
        const profilePath = parseCliFlag(args, '--profile');
        const checkConfig = args.includes('--check-config');
        const res = await verifyEdgeLive({ rootDir, profilePath, checkConfig });
        if (!res.ok) process.exit(1);
    })();
}
