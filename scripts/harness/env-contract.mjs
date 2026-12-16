import fs from 'fs';
import path from 'path';

/**
 * Env Secrets Contract & AI/Cost Rate-Limit Helpers (AI Yak Harness v10).
 *
 * 1. `auditEnvContracts`: compares every `Deno.env.get('VAR')` in serverless
 *    functions against Supabase built-in runtime secrets + `.env.example` +
 *    `profile.overrides.declaredEnvVars`, and checks frontend `VITE_*` usage
 *    for sensitive server-only secret names.
 * 2. `auditCostApiRateLimits`: verifies entrypoint functions calling paid
 *    external APIs (Gemini, OpenAI, Anthropic, Resend, Twilio, or configured
 *    `overrides.resilience.costApiDomains`) enforce quota, auth/rate-limit,
 *    or cron/webhook secret verification.
 */

const BUILTIN_SUPABASE_ENV_VARS = new Set([
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_DB_URL',
    'SB_EXECUTION_CONTEXT',
    'DENO_DEPLOYMENT_ID',
    'DENO_REGION',
]);

const SENSITIVE_SERVER_ENV_NAMES = new Set([
    'SUPABASE_SERVICE_ROLE_KEY',
    'PRIVATE_JWT_KEY',
    'GEMINI_API_KEY',
    'RESEND_API_KEY',
    'TELEGRAM_BOT_TOKEN',
    'BOT_TOKEN',
    'BOT_API_KEY',
    'CRON_SECRET',
    'SESSION_SIGNING_SECRET',
    'TELEGRAM_BOT_WEBHOOK_SECRET',
    'TELEGRAM_WEBHOOK_SECRET',
    'EXCHANGERATE_API_KEY',
]);

const DEFAULT_COST_API_PATTERNS = [
    /generativelanguage\.googleapis\.com/i,
    /api\.openai\.com/i,
    /api\.anthropic\.com/i,
    /api\.resend\.com/i,
    /api\.twilio\.com/i,
    /\bgenerateContentWithFallback\b/,
    /\bGoogleGenerativeAI\b/,
    /\bsendEmail\s*\(/,
];

const DEFAULT_COST_GUARD_PATTERNS = [
    /\bfn_check_and_consume_quota\b/,
    /\bcheckAndConsumeQuota\b/,
    /\bsoftCheck\w*\b/,
    /\bCRON_SECRET\b/,
    /\bBOT_API_KEY\b/,
    /\bTELEGRAM_BOT_WEBHOOK_SECRET\b/,
    /\bTELEGRAM_WEBHOOK_SECRET\b/,
    /\bresolveAuthenticatedUserId\b/,
    /\brequireDevAccess\b/,
    /\bisRateLimited\b/,
    /\brate_limit\b/i,
];

export function parseEnvExampleKeys(rootDir) {
    const keys = new Set();
    const envExamplePath = path.join(rootDir, '.env.example');
    if (!fs.existsSync(envExamplePath)) return keys;
    const raw = fs.readFileSync(envExamplePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const m = trimmed.match(/^([A-Z0-9_]+)\s*=/);
        if (m) keys.add(m[1]);
    }
    return keys;
}

export function stripJsComments(code) {
    return code
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
}

export function auditEnvContracts(serverFiles, options = {}) {
    const {
        rootDir = process.cwd(),
        profile = {},
        frontendFiles = [],
    } = options;

    const declared = new Set([
        ...BUILTIN_SUPABASE_ENV_VARS,
        ...parseEnvExampleKeys(rootDir),
        ...(profile?.overrides?.declaredEnvVars || []),
    ]);

    const violations = [];
    const seen = new Set();

    const envRegex = /\bDeno\.env\.get\s*\(\s*['"]([A-Z0-9_]+)['"]\s*\)/g;
    for (const { relPath, content } of serverFiles) {
        const cleaned = stripJsComments(content);
        let m;
        while ((m = envRegex.exec(cleaned)) !== null) {
            const varName = m[1];
            if (!declared.has(varName)) {
                const key = `ENV_SECRET_UNDECLARED:${varName}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    violations.push({
                        rule: 'ENV_SECRET_UNDECLARED',
                        key,
                        file: relPath,
                        message: `Переменная окружения '${varName}' используется в '${relPath}', но не задекларирована в .env.example или overrides.declaredEnvVars.`,
                    });
                }
            }
        }
    }

    // Check frontend VITE_* references against sensitive server-only secret names
    for (const { relPath, content } of frontendFiles) {
        const cleaned = stripJsComments(content);
        const viteMatches = cleaned.matchAll(/\bimport\.meta\.env\.VITE_([A-Z0-9_]+)\b/g);
        for (const vm of viteMatches) {
            const fullVar = `VITE_${vm[1]}`;
            if (SENSITIVE_SERVER_ENV_NAMES.has(vm[1])) {
                const key = `ENV_FRONTEND_SECRET_LEAK:${relPath}:${fullVar}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    violations.push({
                        rule: 'ENV_FRONTEND_SECRET_LEAK',
                        key,
                        file: relPath,
                        message: `Клиентский файл '${relPath}' обращается к '${fullVar}' — серверный секрет не должен попадать в браузерный бандл.`,
                    });
                }
            }
        }
    }

    return violations;
}

export function auditCostApiRateLimits(serverFiles, options = {}) {
    const profile = options.profile || {};
    const cfg = profile?.overrides?.resilience || {};
    const extraDomains = (cfg.costApiDomains || []).map(d => new RegExp(d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    const extraGuards = (cfg.quotaHelpers || []).map(h => new RegExp(`\\b${h}\\b`));

    const costPatterns = [...DEFAULT_COST_API_PATTERNS, ...extraDomains];
    const guardPatterns = [...DEFAULT_COST_GUARD_PATTERNS, ...extraGuards];

    // Group files by entrypoint Edge Function folder (skip `_shared/`)
    const byFunction = new Map();
    for (const f of serverFiles) {
        const m = f.relPath.match(/^supabase\/functions\/([^/]+)\//);
        if (!m || m[1].startsWith('_')) continue;
        const fnName = m[1];
        if (!byFunction.has(fnName)) byFunction.set(fnName, []);
        byFunction.get(fnName).push(f);
    }

    const violations = [];
    for (const [fnName, fnFiles] of byFunction.entries()) {
        const combined = fnFiles.map(f => stripJsComments(f.content)).join('\n');
        const entryFile = fnFiles[0].relPath;
        const callsCostApi = costPatterns.some(re => re.test(combined));
        if (!callsCostApi) continue;

        const hasGuard = guardPatterns.some(re => re.test(combined));
        if (!hasGuard) {
            violations.push({
                rule: 'EDGE_COST_API_UNPROTECTED',
                key: `EDGE_COST_API_UNPROTECTED:${fnName}`,
                file: entryFile,
                message: `Edge Function '${fnName}' вызывает платный внешний API (AI/Email/SMS), но не содержит проверки квоты, авторизации или webhook/cron-секрета.`,
            });
        }
    }

    return violations;
}
