#!/usr/bin/env node
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
    checkRatchetHealth,
    loadRepoProfile,
} from './profile-loader.mjs';
import { normalizeArgTypes } from './sql-parser.mjs';
import { auditCumulativeSqlSecurity } from '../verify-db-security.mjs';

/**
 * Live PostgreSQL System Catalog Security Audit (AI Yak Harness v3).
 *
 * Queries read-only system catalogs (`pg_proc`, `pg_policies`, `pg_trigger`)
 * and normalizes rows into the exact `CumulativeSqlState` shape used by
 * `auditCumulativeSqlSecurity()`, catching manual Dashboard / hotfix drift.
 */

export const LIVE_CATALOG_SQL = `
SELECT json_build_object(
  'functions', COALESCE((
    SELECT json_agg(json_build_object(
      'name', p.proname,
      'raw_args', pg_get_function_identity_arguments(p.oid),
      'return_type', pg_get_function_result(p.oid),
      'is_security_definer', p.prosecdef,
      'proconfig', p.proconfig,
      'proacl', p.proacl::text[],
      'body', p.prosrc
    ))
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind = 'f'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
      )
  ), '[]'::json),
  'policies', COALESCE((
    SELECT json_agg(json_build_object(
      'table', pol.tablename,
      'name', pol.policyname,
      'command', pol.cmd,
      'roles', pol.roles,
      'qual', COALESCE(pol.qual, ''),
      'with_check', COALESCE(pol.with_check, '')
    ))
    FROM pg_policies pol
    WHERE pol.schemaname = 'public'
  ), '[]'::json),
  'triggers', COALESCE((
    SELECT json_agg(json_build_object(
      'name', t.tgname,
      'table', c.relname,
      'tgtype', t.tgtype,
      'function_name', p.proname,
      'function_body', p.prosrc
    ))
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE n.nspname = 'public'
      AND NOT t.tgisinternal
      AND t.tgenabled <> 'D'
  ), '[]'::json)
)::text AS catalog_json;
`.trim();

function sanitizeError(msg, secrets = []) {
    let out = String(msg || '');
    for (const s of secrets) {
        if (s && s.length > 4) {
            out = out.split(s).join('[REDACTED]');
        }
    }
    return out.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]');
}

function parseProacl(proacl) {
    // In PostgreSQL, proacl IS NULL means default privileges: EXECUTE is granted to PUBLIC.
    if (proacl === null || proacl === undefined) {
        return { revokedFromPublic: false, grantedToAuthenticated: true };
    }
    const entries = Array.isArray(proacl) ? proacl : [];
    let publicHasExec = false;
    let authHasExec = false;

    for (const entry of entries) {
        if (typeof entry !== 'string') continue;
        const eqIdx = entry.indexOf('=');
        const slashIdx = entry.indexOf('/');
        if (eqIdx === -1) continue;
        const grantee = entry.slice(0, eqIdx).trim().replace(/^"|"$/g, '').toLowerCase();
        const privs = entry.slice(eqIdx + 1, slashIdx === -1 ? undefined : slashIdx);
        const hasExec = privs.includes('X');
        if (grantee === '' && hasExec) publicHasExec = true;
        if (grantee === 'authenticated' && hasExec) authHasExec = true;
    }

    return {
        revokedFromPublic: !publicHasExec,
        grantedToAuthenticated: publicHasExec || authHasExec,
    };
}

function normalizePolicyQual(rawQual) {
    let q = String(rawQual || '').trim();
    while (q.startsWith('(') && q.endsWith(')')) {
        const inner = q.slice(1, -1).trim();
        // Only strip outer parens if they wrap the whole expression
        let depth = 0;
        let balanced = true;
        for (const ch of inner) {
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            if (depth < 0) { balanced = false; break; }
        }
        if (!balanced || depth !== 0) break;
        q = inner;
    }
    return q;
}

function decodeTriggerEvents(tgtype) {
    const num = Number(tgtype) || 0;
    const timing = (num & 2) !== 0 ? 'BEFORE' : 'AFTER';
    const events = [];
    if ((num & 4) !== 0) events.push('INSERT');
    if ((num & 8) !== 0) events.push('DELETE');
    if ((num & 16) !== 0) events.push('UPDATE');
    return { timing, events };
}

/**
 * Pure normalizer: converts raw PostgreSQL catalog JSON into `CumulativeSqlState`.
 */
export function buildLiveSqlStateFromCatalogRows(catalog = {}) {
    const functions = new Map();
    const policies = new Map();
    const triggers = new Map();
    const tables = new Map();

    for (const row of catalog.functions || []) {
        const name = String(row.name || '').toLowerCase();
        if (!name) continue;
        const rawArgs = String(row.raw_args || '');
        const normArgs = normalizeArgTypes(rawArgs);
        const signature = `${name}(${normArgs})`;
        const returnType = String(row.return_type || '').toLowerCase();
        const body = String(row.body || '');
        const proconfig = Array.isArray(row.proconfig) ? row.proconfig : [];
        const { revokedFromPublic, grantedToAuthenticated } = parseProacl(row.proacl);

        functions.set(signature, {
            name,
            signature,
            rawArgs,
            isSecurityDefiner: Boolean(row.is_security_definer),
            lostSecurityDefiner: false,
            hasSearchPath: proconfig.some(c => /^search_path\s*=/i.test(String(c))),
            returnsTrigger: returnType === 'trigger',
            acceptsUserIdParam: /\bp?_?(?:target_|source_)?user_id\b/i.test(rawArgs),
            hasAuthUidCheck: /\bauth\.uid\s*\(\s*\)/i.test(body) || /request\.jwt\.claim\.sub/i.test(body),
            revokedFromPublic,
            grantedToAuthenticated,
            body,
            sourceFile: 'live:pg_proc',
        });
    }

    for (const pol of catalog.policies || []) {
        const table = String(pol.table || '').toLowerCase();
        const name = String(pol.name || '');
        if (!table || !name) continue;
        const rawRoles = Array.isArray(pol.roles)
            ? pol.roles
            : typeof pol.roles === 'string'
                ? pol.roles.replace(/^\{|\}$/g, '').split(',')
                : [];
        const roles = rawRoles
            .map(r => String(r).trim().replace(/^["']|["']$/g, '').toLowerCase())
            .filter(Boolean);
        policies.set(`${table}::${name.toLowerCase()}`, {
            table,
            name,
            command: String(pol.command || 'ALL').toUpperCase(),
            roles: roles.length > 0 ? roles : ['public'],
            usingExpr: normalizePolicyQual(pol.qual),
            withCheckExpr: normalizePolicyQual(pol.with_check),
            sourceFile: 'live:pg_policies',
        });
    }

    for (const trg of catalog.triggers || []) {
        const table = String(trg.table || '').toLowerCase();
        const name = String(trg.name || '').toLowerCase();
        const fnName = String(trg.function_name || '').toLowerCase();
        if (!table || !name) continue;
        const { timing, events } = decodeTriggerEvents(trg.tgtype);
        triggers.set(`${table}::${name}`, {
            name,
            table,
            timing,
            events,
            functionName: fnName,
            sourceFile: 'live:pg_trigger',
        });

        // Ensure trigger function body is available in `functions` map even if non-public
        if (fnName && trg.function_body && !Array.from(functions.values()).some(f => f.name === fnName)) {
            functions.set(`${fnName}()`, {
                name: fnName,
                signature: `${fnName}()`,
                rawArgs: '',
                isSecurityDefiner: false,
                lostSecurityDefiner: false,
                hasSearchPath: false,
                returnsTrigger: true,
                acceptsUserIdParam: false,
                hasAuthUidCheck: false,
                revokedFromPublic: true,
                grantedToAuthenticated: false,
                body: String(trg.function_body),
                sourceFile: 'live:pg_trigger',
            });
        }
    }

    return { functions, policies, triggers, tables };
}

async function fetchCatalogViaPsql(dbUrl) {
    try {
        const out = execFileSync(
            'psql',
            [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', LIVE_CATALOG_SQL],
            {
                encoding: 'utf8',
                timeout: 15000,
                env: { ...process.env, PGOPTIONS: '-c default_transaction_read_only=on' },
                stdio: ['ignore', 'pipe', 'pipe'],
            }
        ).trim();
        return JSON.parse(out);
    } catch (err) {
        throw new Error(`psql live catalog query failed: ${sanitizeError(err?.stderr || err?.message, [dbUrl])}`);
    }
}

async function fetchCatalogViaManagementApi(projectRef, accessToken, fetchImpl = fetch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const res = await fetchImpl(`https://api.supabase.com/v1/projects/${projectRef}/database/query`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ query: LIVE_CATALOG_SQL }),
            signal: controller.signal,
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status} from Supabase Management API`);
        }
        const rows = await res.json();
        const raw = Array.isArray(rows) && rows[0]?.catalog_json ? rows[0].catalog_json : null;
        if (!raw) throw new Error('Unexpected empty response from Management API');
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (err) {
        throw new Error(`Management API catalog query failed: ${sanitizeError(err?.message, [accessToken])}`);
    } finally {
        clearTimeout(timer);
    }
}

function fetchCatalogViaSupabaseCli(rootDir) {
    try {
        const out = execFileSync(
            'npx',
            ['--no-install', 'supabase', 'db', 'query', '--linked', '-o', 'json', LIVE_CATALOG_SQL],
            {
                cwd: rootDir,
                encoding: 'utf8',
                timeout: 25000,
                stdio: ['ignore', 'pipe', 'pipe'],
            }
        );
        const jsonStart = out.indexOf('{');
        if (jsonStart === -1) {
            throw new Error('Unexpected non-JSON output from supabase db query');
        }
        const parsed = JSON.parse(out.slice(jsonStart));
        const raw = Array.isArray(parsed?.rows) && parsed.rows[0]?.catalog_json
            ? parsed.rows[0].catalog_json
            : null;
        if (!raw) throw new Error('Empty catalog_json from supabase db query');
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (err) {
        throw new Error(`supabase CLI live catalog query failed: ${sanitizeError(err?.stderr || err?.message)}`);
    }
}

function resolveProjectRef(rootDir) {
    if (process.env.SUPABASE_PROJECT_REF) return process.env.SUPABASE_PROJECT_REF.trim();
    const refPath = path.join(rootDir, 'supabase', '.temp', 'project-ref');
    if (fs.existsSync(refPath)) {
        return fs.readFileSync(refPath, 'utf8').trim();
    }
    return null;
}

/**
 * Runs the Live DB Security Audit against a real PostgreSQL / Supabase instance.
 */
export async function runLiveDbSecurityAudit(options = {}) {
    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Live DB Security Audit v3] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [], baselined: [], staleBaseline: [] };
    }

    let catalog = null;
    if (typeof options.queryCatalogFn === 'function') {
        catalog = await options.queryCatalogFn(LIVE_CATALOG_SQL);
    } else {
        const dbUrl = options.dbUrl || process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
        const accessToken = options.accessToken || process.env.SUPABASE_ACCESS_TOKEN;
        const projectRef = options.projectRef || resolveProjectRef(rootDir);

        if (dbUrl) {
            catalog = await fetchCatalogViaPsql(dbUrl);
        } else if (accessToken && projectRef) {
            catalog = await fetchCatalogViaManagementApi(projectRef, accessToken, options.fetchImpl);
        } else if (!options.disableCliFallback && projectRef && fs.existsSync(path.join(rootDir, 'supabase', '.temp', 'project-ref'))) {
            catalog = fetchCatalogViaSupabaseCli(rootDir);
        } else {
            const msg = 'Не заданы креды для Live DB Audit (нужен SUPABASE_DB_URL / DATABASE_URL или SUPABASE_ACCESS_TOKEN + SUPABASE_PROJECT_REF).';
            if (options.allowMissingCreds) {
                console.log(`⚠️ [Live DB Security Audit v3] Пропущено: ${msg}`);
                return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [] };
            }
            console.error(`🛑 [Live DB Security Audit v3] ${msg}`);
            return { ok: false, skipped: true, violations: [{ rule: 'LIVE_DB_CREDS_MISSING', message: msg }], baselined: [], staleBaseline: [] };
        }
    }

    const state = buildLiveSqlStateFromCatalogRows(catalog);
    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditCumulativeSqlSecurity(state, profile, {
        // Live pg_proc does not retain migration history of prior SECURITY DEFINER attributes
        ignoreStalePrefixes: ['DB_LOST_SECURITY_DEFINER:'],
    });

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [LIVE DB SECURITY AUDIT v3] ОБНАРУЖЕНЫ УЯЗВИМОСТИ В ЖИВОЙ БД:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline };
    }

    const ratchet = checkRatchetHealth('Live DB Security Audit v3', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline };
    }

    console.log(
        `🛡️ [Live DB Security Audit v3] Живой каталог проверен (${state.functions.size} функций, ${state.policies.size} RLS-политик, ${state.triggers.size} триггеров): 0 новых нарушений (baseline: ${baselined.length}).`
    );
    return { ok: true, skipped: false, violations, baselined, staleBaseline };
}
