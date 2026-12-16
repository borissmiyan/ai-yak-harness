#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    dedupeSorted,
    getProfilePath,
    loadRepoProfile,
    parseCliFlag,
    walkFiles,
} from './harness/profile-loader.mjs';
import { buildCumulativeSqlState, loadProjectMigrations } from './harness/sql-parser.mjs';

/**
 * Deep Repo Profiler for AI Yak Harness v2 (`npm run harness:profile`).
 *
 * Scans any repository (zero project hardcoding) and builds a structured
 * `.harness/repo-profile.json` separated into:
 * - `detected`: auto-discovered stack, auth/MFA helpers, Edge Functions, stores,
 *   SQL tables/RPCs, and multi-tenant privacy axes.
 * - `overrides`: human/domain-specific rules preserved untouched on re-profile.
 * - `baseline`: ratchet list of known legacy exceptions (never overwritten by --write).
 *
 * Modes:
 *   --write           Create or non-destructively update `.harness/repo-profile.json`
 *   --check           Profile Drift Gate: fails if new unclassified stores/functions appear
 *   --json            Print detected profile to stdout
 *   --root <dir>      Target repo root (default: process.cwd())
 */

const PRIVACY_AXIS_CANDIDATES = [
    'family_group_id',
    'organization_id',
    'workspace_id',
    'tenant_id',
    'team_id',
];

function detectStack(rootDir) {
    const pkgPath = path.join(rootDir, 'package.json');
    const deps = {};
    if (fs.existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            Object.assign(deps, pkg.dependencies || {}, pkg.devDependencies || {});
        } catch {
            // ignore malformed package.json
        }
    }

    return {
        react: Boolean(deps.react),
        vite: Boolean(deps.vite),
        nextjs: Boolean(deps.next),
        supabase: Boolean(deps['@supabase/supabase-js']) || fs.existsSync(path.join(rootDir, 'supabase')),
        edgeFunctions: fs.existsSync(path.join(rootDir, 'supabase', 'functions')),
        zustand: Boolean(deps.zustand),
        jotai: Boolean(deps.jotai),
        tanstackQuery: Boolean(deps['@tanstack/react-query']),
        dexie: Boolean(deps.dexie),
        telegramMiniApp: Boolean(deps['@telegram-apps/sdk-react'] || deps['@twa-dev/sdk']),
        cloudflareWorkers: fs.existsSync(path.join(rootDir, 'wrangler.toml')) || fs.existsSync(path.join(rootDir, 'wrangler.jsonc')),
    };
}

function detectEdgeFunctionsAndHelpers(rootDir) {
    const functionsDir = path.join(rootDir, 'supabase', 'functions');
    const functions = [];
    const customAuthHelpers = new Set();
    const mfaHelpers = new Set();
    const tokenHelpers = new Set();

    if (!fs.existsSync(functionsDir)) {
        return { functions, customAuthHelpers: [], mfaHelpers: [], tokenHelpers: [] };
    }

    const entries = fs.readdirSync(functionsDir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.')) {
            const indexTs = path.join(functionsDir, entry.name, 'index.ts');
            if (fs.existsSync(indexTs)) {
                functions.push(entry.name);
            }
        }
    }
    functions.sort();

    // Inspect _shared/*.ts for exported auth/MFA/token helpers
    const sharedDir = path.join(functionsDir, '_shared');
    const sharedFiles = walkFiles(sharedDir, ['.ts'], { ignoreTests: true });
    for (const file of sharedFiles) {
        const content = fs.readFileSync(file, 'utf8');
        for (const m of content.matchAll(/export\s+(?:async\s+)?function\s+([a-zA-Z0-9_]+)/g)) {
            const fnName = m[1];
            if (/(?:resolve|verify|get).*Auth(?:enticated)?User/i.test(fnName)) {
                customAuthHelpers.add(fnName);
            }
            if (/(?:is|check|require|verify).*Mfa|Aal2/i.test(fnName)) {
                mfaHelpers.add(fnName);
            }
            if (/resolve.*BotToken|get.*BotToken/i.test(fnName)) {
                tokenHelpers.add(fnName);
            }
        }
    }

    return {
        functions,
        customAuthHelpers: Array.from(customAuthHelpers).sort(),
        mfaHelpers: Array.from(mfaHelpers).sort(),
        tokenHelpers: Array.from(tokenHelpers).sort(),
    };
}

function detectFrontendArchitecture(rootDir) {
    const srcDir = path.join(rootDir, 'src');
    const srcFiles = walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true });

    const stores = [];
    const resetLocations = new Set();
    const privacyAxes = new Map();
    let mfaFlagName = null;
    let hasMutationQueue = false;

    for (const file of srcFiles) {
        const rel = path.relative(rootDir, file).replace(/\\/g, '/');
        const content = fs.readFileSync(file, 'utf8');

        // Detect Zustand stores
        if (/\bfrom\s+['"]zustand['"]/.test(content) && /\bcreate(?:<[^>]*>)?\s*\(/.test(content)) {
            const storeExport = content.match(/export\s+const\s+(use[A-Za-z0-9_]+Store)\b/);
            stores.push({
                file: rel,
                name: storeExport ? storeExport[1] : path.basename(file, path.extname(file)),
            });
        }

        // Detect auth reset / logout hub
        if (/\blogout\s*[:=]/.test(content) && (/signOut\s*\(/.test(content) || /clearDexie/.test(content))) {
            resetLocations.add(rel);
        }

        // Detect MFA challenge gate flag
        if (!mfaFlagName) {
            const mfaMatch = content.match(/\b(isMfaChallengeRequired|mfaRequired|requiresMfa)\b/);
            if (mfaMatch) mfaFlagName = mfaMatch[1];
        }

        // Detect Dexie / offline mutation queue
        if (/\bmutation_queue\.add\s*\(/.test(content)) {
            hasMutationQueue = true;
        }

        // Detect multi-tenant / group privacy axes
        for (const axis of PRIVACY_AXIS_CANDIDATES) {
            if (content.includes(axis)) {
                if (!privacyAxes.has(axis)) privacyAxes.set(axis, []);
                privacyAxes.get(axis).push(rel);
            }
        }
    }

    stores.sort((a, b) => a.file.localeCompare(b.file));

    const detectedAxes = {};
    for (const [axis, files] of privacyAxes.entries()) {
        if (files.length >= 2) {
            detectedAxes[axis] = { fileCount: files.length };
        }
    }

    return {
        stores,
        resetLocations: Array.from(resetLocations).sort(),
        mfaFlagName,
        hasMutationQueue,
        privacyAxes: detectedAxes,
    };
}

function detectDatabaseSummary(rootDir) {
    const migrations = loadProjectMigrations(rootDir);
    if (migrations.length === 0) {
        return {
            migrationCount: 0,
            tableCount: 0,
            securityDefinerRpcCount: 0,
            tablesWithUserId: [],
            privacyAxisTables: {},
        };
    }

    const state = buildCumulativeSqlState(migrations);
    const tablesWithUserId = [];
    const privacyAxisTables = {};

    for (const [tName, tbl] of state.tables.entries()) {
        if (tbl.isView) continue;
        if (tbl.columns.has('user_id')) tablesWithUserId.push(tName);
        for (const axis of PRIVACY_AXIS_CANDIDATES) {
            if (tbl.columns.has(axis)) {
                if (!privacyAxisTables[axis]) privacyAxisTables[axis] = [];
                privacyAxisTables[axis].push(tName);
            }
        }
    }

    let securityDefinerRpcCount = 0;
    for (const fn of state.functions.values()) {
        if (fn.isSecurityDefiner && !fn.returnsTrigger) {
            securityDefinerRpcCount++;
        }
    }

    tablesWithUserId.sort();
    for (const axis of Object.keys(privacyAxisTables)) {
        privacyAxisTables[axis].sort();
    }

    return {
        migrationCount: migrations.length,
        tableCount: state.tables.size,
        securityDefinerRpcCount,
        tablesWithUserId,
        privacyAxisTables,
    };
}

/**
 * Generates the auto-detected section of the repository profile.
 */
export function scanRepositoryProfile(rootDir = process.cwd()) {
    const stack = detectStack(rootDir);
    const backend = detectEdgeFunctionsAndHelpers(rootDir);
    const frontend = detectFrontendArchitecture(rootDir);
    const database = detectDatabaseSummary(rootDir);

    return {
        stack,
        backend,
        frontend,
        database,
    };
}

/**
 * Non-destructively merges newly detected data into an existing profile while
 * strictly preserving `overrides` and `baseline`.
 */
export function mergeProfileNonDestructive(existing, detected) {
    const base = existing && typeof existing === 'object' ? existing : {};
    return {
        version: '2.0',
        updatedAt: new Date().toISOString(),
        detected,
        overrides: base.overrides && typeof base.overrides === 'object' ? base.overrides : {
            piiTables: [],
            serverOwnedColumns: {},
            sensitiveFunctions: [],
            centralizedEnvVars: [],
            storeScopes: {},
            privacyGuards: [],
        },
        baseline: base.baseline && typeof base.baseline === 'object' ? {
            dbSecurity: [],
            backendAuth: [],
            frontendIsolation: [],
            domainInvariants: [],
            edgeContracts: [],
            ...base.baseline,
        } : {
            dbSecurity: [],
            backendAuth: [],
            frontendIsolation: [],
            domainInvariants: [],
            edgeContracts: [],
        },
    };
}

/**
 * Profile Drift Detection (`--check`): verifies that newly added stores or
 * Edge Functions are registered in `.harness/repo-profile.json`.
 */
export function checkProfileDrift(rootDir = process.cwd(), customProfilePath = null) {
    const existing = loadRepoProfile(rootDir, customProfilePath);
    if (!existing) {
        return {
            ok: false,
            drifts: ['Missing .harness/repo-profile.json. Run: npm run harness:profile -- --write'],
        };
    }

    const current = scanRepositoryProfile(rootDir);
    const drifts = [];

    // 1. Check for new unclassified Zustand stores
    const knownStores = new Set([
        ...(existing.detected?.frontend?.stores || []).map(s => s.file),
        ...Object.keys(existing.overrides?.storeScopes || {}),
    ]);
    for (const store of current.frontend.stores) {
        if (!knownStores.has(store.file)) {
            drifts.push(
                `Unclassified store detected: ${store.name} (${store.file}). Classify as "user-scoped" or "ui-only" in .harness/repo-profile.json (overrides.storeScopes) and run npm run harness:profile -- --write.`
            );
        }
    }

    // 2. Check for new Edge Functions not yet profiled
    const knownFunctions = new Set(existing.detected?.backend?.functions || []);
    for (const fn of current.backend.functions) {
        if (!knownFunctions.has(fn)) {
            drifts.push(
                `Unprofiled Edge Function detected: supabase/functions/${fn}. Run npm run harness:profile -- --write and classify sensitivity in overrides.sensitiveFunctions if needed.`
            );
        }
    }

    return { ok: drifts.length === 0, drifts };
}

/**
 * Ratchet Auto-Shrink (`--prune-baseline`): removes stale and duplicate baseline
 * entries across all gates without ever adding new violations or wiping skipped gates.
 */
export async function pruneProfileBaseline(rootDir = process.cwd(), customProfilePath = null) {
    const profilePath = getProfilePath(rootDir, customProfilePath);
    const existing = loadRepoProfile(rootDir, customProfilePath);
    if (!existing) {
        throw new Error('Missing .harness/repo-profile.json. Run: npm run harness:profile -- --write');
    }

    const [
        { verifyDbSecurity },
        { verifyBackendAuth },
        { verifyFrontendIsolation },
        { verifyDomainInvariants },
        { verifyEdgeContracts },
        { verifyUiCraft },
        { verifyUiAndI18n },
        { verifyAsyncHygiene },
        { verifyFinancialMath },
    ] = await Promise.all([
        import('./verify-db-security.mjs'),
        import('./verify-backend-auth.mjs'),
        import('./verify-frontend-isolation.mjs'),
        import('./verify-domain-invariants.mjs'),
        import('./verify-edge-contracts.mjs'),
        import('./verify-ui-craft.mjs'),
        import('./verify-ui-and-i18n-hygiene.mjs'),
        import('./verify-async-hygiene.mjs'),
        import('./verify-financial-math.mjs'),
    ]);

    const gates = [
        { key: 'dbSecurity', run: () => verifyDbSecurity({ rootDir, profile: existing }) },
        { key: 'backendAuth', run: () => verifyBackendAuth({ rootDir, profile: existing }) },
        { key: 'frontendIsolation', run: () => verifyFrontendIsolation({ rootDir, profile: existing }) },
        { key: 'domainInvariants', run: () => verifyDomainInvariants({ rootDir, profile: existing }) },
        { key: 'edgeContracts', run: () => verifyEdgeContracts({ rootDir, profile: existing }) },
        { key: 'uiCraft', run: () => verifyUiCraft({ rootDir, profile: existing }) },
        { key: 'uiAndI18n', run: () => verifyUiAndI18n({ rootDir, profile: existing }) },
        { key: 'asyncHygiene', run: () => verifyAsyncHygiene({ rootDir, profile: existing }) },
        { key: 'financialMath', run: () => verifyFinancialMath({ rootDir, profile: existing }) },
    ];

    const updatedBaseline = { ...(existing.baseline || {}) };
    const summary = {};

    for (const gate of gates) {
        const before = Array.isArray(updatedBaseline[gate.key]) ? updatedBaseline[gate.key] : [];
        const res = gate.run();
        // Safety guard: never wipe baseline if gate was skipped or bypassed
        if (res.skipped) {
            summary[gate.key] = { before: before.length, after: before.length, skipped: true };
            continue;
        }
        const activeBaselined = dedupeSorted((res.baselined || []).map(v => v.key));
        updatedBaseline[gate.key] = activeBaselined;
        summary[gate.key] = {
            before: before.length,
            after: activeBaselined.length,
            removed: Math.max(0, before.length - activeBaselined.length),
            skipped: false,
        };
    }

    const nextProfile = {
        ...existing,
        updatedAt: new Date().toISOString(),
        baseline: updatedBaseline,
    };
    fs.writeFileSync(profilePath, JSON.stringify(nextProfile, null, 2) + '\n', 'utf8');
    return { profilePath, summary };
}

async function runCli() {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const profilePathFlag = parseCliFlag(args, '--profile');
    const isWrite = args.includes('--write');
    const isCheck = args.includes('--check');
    const isJson = args.includes('--json');
    const isPrune = args.includes('--prune-baseline');

    if (isPrune) {
        const { summary } = await pruneProfileBaseline(rootDir, profilePathFlag);
        console.log('\n🧹 [Harness Profile] Ratchet Auto-Shrink (--prune-baseline) завершён:');
        for (const [key, stat] of Object.entries(summary)) {
            if (stat.skipped) {
                console.log(`   ⏭️  ${key}: пропущено (gate skipped), baseline сохранён (${stat.before})`);
            } else {
                console.log(`   ✅ ${key}: ${stat.before} → ${stat.after} (удалено stale/дублей: ${stat.removed})`);
            }
        }
        return;
    }

    if (isCheck) {
        const result = checkProfileDrift(rootDir, profilePathFlag);
        if (!result.ok) {
            console.error('\n🛑 [HARNESS PROFILE DRIFT] Обнаружены новые неклассифицированные сущности:');
            for (const d of result.drifts) console.error(`  ❌ ${d}`);
            process.exit(1);
        }
        console.log('✅ [Harness Profile] Профиль репозитория актуален (0 расхождений).');
        return;
    }

    const detected = scanRepositoryProfile(rootDir);
    const existing = loadRepoProfile(rootDir, profilePathFlag);
    const merged = mergeProfileNonDestructive(existing, detected);

    if (isJson) {
        console.log(JSON.stringify(merged, null, 2));
        return;
    }

    if (isWrite) {
        const outPath = getProfilePath(rootDir, profilePathFlag);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
        console.log(`✅ [Harness Profile] Профиль сохранён (overrides и baseline сохранены): ${path.relative(rootDir, outPath)}`);
        console.log(`   Стек: React=${detected.stack.react}, Supabase=${detected.stack.supabase}, Zustand=${detected.stack.zustand}, Dexie=${detected.stack.dexie}`);
        console.log(`   Обнаружено: ${detected.database.migrationCount} миграций, ${detected.backend.functions.length} Edge Functions, ${detected.frontend.stores.length} сторов.`);
        return;
    }

    console.log('ℹ️ [Harness Profile] Используйте --write для обновления профиля, --check для проверки дрейфа, или --json для вывода.');
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    runCli();
}
