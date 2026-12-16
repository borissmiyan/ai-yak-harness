#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    checkRatchetHealth,
    computeStaleBaseline,
    dedupeSorted,
    hasIgnoreDirective,
    isBaselineMatch,
    loadRepoProfile,
    parseCliFlag,
    walkFiles,
} from './harness/profile-loader.mjs';

/**
 * Client <-> Edge Function Contract & Spoofing Gate (AI Yak Harness v3).
 *
 * 1. EC_UNKNOWN_FUNCTION      — supabase.functions.invoke('<fn>') targets missing supabase/functions/<fn>/index.ts
 * 2. EC_BODY_KEY_MISMATCH     — static top-level key in invoke(..., { body: { k } }) is never read by Edge Function
 * 3. EC_CLIENT_BODY_SPOOFING  — client-supplied sensitive field from req.json()/req.text() passed into
 *                               .insert()/.update()/.rpc() without verifying against authenticated user id
 */

const DEFAULT_SPOOFABLE_FIELDS = [
    'userId',
    'user_id',
    'senderId',
    'sender_id',
    'creditorId',
    'creditor_id',
    'is_premium',
    'isPremium',
    'subscription_tier',
    'subscriptionTier',
    'amount_xp',
    'is_superadmin',
];

function findMatchingBrace(str, openIdx) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    for (let i = openIdx; i < str.length; i++) {
        const ch = str[i];
        const prev = i > 0 ? str[i - 1] : '';
        if (inSingle) {
            if (ch === "'" && prev !== '\\') inSingle = false;
            continue;
        }
        if (inDouble) {
            if (ch === '"' && prev !== '\\') inDouble = false;
            continue;
        }
        if (inTemplate) {
            if (ch === '`' && prev !== '\\') inTemplate = false;
            continue;
        }
        if (ch === "'") { inSingle = true; continue; }
        if (ch === '"') { inDouble = true; continue; }
        if (ch === '`') { inTemplate = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/**
 * Extracts only top-level keys from an object literal `{ a: 1, b, c: { d: 2 } }`.
 * Returns null if the object uses spread (`...`) or is non-literal.
 */
export function extractTopLevelObjectKeys(objLiteral) {
    if (!objLiteral || objLiteral[0] !== '{' || objLiteral[objLiteral.length - 1] !== '}') {
        return null;
    }
    const inner = objLiteral.slice(1, -1);
    const entries = [];
    let current = '';
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;

    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        const prev = i > 0 ? inner[i - 1] : '';
        if (inSingle) { if (ch === "'" && prev !== '\\') inSingle = false; current += ch; continue; }
        if (inDouble) { if (ch === '"' && prev !== '\\') inDouble = false; current += ch; continue; }
        if (inTemplate) { if (ch === '`' && prev !== '\\') inTemplate = false; current += ch; continue; }
        if (ch === "'") { inSingle = true; current += ch; continue; }
        if (ch === '"') { inDouble = true; current += ch; continue; }
        if (ch === '`') { inTemplate = true; current += ch; continue; }
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
        else if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth--;
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth--;

        if (ch === ',' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
            entries.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) entries.push(current.trim());

    const keys = [];
    for (const rawEntry of entries) {
        const entry = rawEntry.replace(/^\/\/[^\n]*\n?/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
        if (!entry) continue;
        if (entry.startsWith('...')) return null; // dynamic spread — skip static key check
        const keyMatch = entry.match(/^['"]?([A-Za-z_$][A-Za-z0-9_$-]*)['"]?\s*(?::|$)/);
        if (keyMatch) {
            keys.push(keyMatch[1]);
        }
    }
    return keys;
}

/**
 * Extracts `supabase.functions.invoke(<literal>, { body: { ... } })` calls from client code.
 */
export function extractInvocations(content) {
    const results = [];
    // Matches string literal or template literal with static leading segment
    const invokeRe = /\.functions\.invoke\s*(?:<[^>]*>)?\s*\(\s*(?:'([^']+)'|"([^"]+)"|`([a-zA-Z0-9_-]+)(?:[?/][^`]*)?`)/g;
    let m;
    while ((m = invokeRe.exec(content)) !== null) {
        const rawTarget = m[1] || m[2] || m[3] || '';
        const fnName = rawTarget.split(/[?/]/)[0].trim();
        if (!fnName) continue;

        // Inspect arguments after the function name to see if `body: { ... }` is passed
        const afterTarget = content.slice(m.index + m[0].length, m.index + m[0].length + 1200);
        let bodyKeys = null;
        const commaIdx = afterTarget.indexOf(',');
        const closeParenEarly = afterTarget.indexOf(')');
        if (commaIdx !== -1 && (closeParenEarly === -1 || commaIdx < closeParenEarly)) {
            const optsStart = afterTarget.indexOf('{', commaIdx);
            if (optsStart !== -1 && optsStart < commaIdx + 40) {
                const optsEnd = findMatchingBrace(afterTarget, optsStart);
                if (optsEnd !== -1) {
                    const optsBlock = afterTarget.slice(optsStart, optsEnd + 1);
                    const bodyMatch = /\bbody\s*:\s*\{/.exec(optsBlock);
                    if (bodyMatch) {
                        const bodyOpenIdx = bodyMatch.index + bodyMatch[0].length - 1;
                        const bodyCloseIdx = findMatchingBrace(optsBlock, bodyOpenIdx);
                        if (bodyCloseIdx !== -1) {
                            bodyKeys = extractTopLevelObjectKeys(optsBlock.slice(bodyOpenIdx, bodyCloseIdx + 1));
                        }
                    }
                }
            }
        }
        results.push({ fnName, bodyKeys });
    }
    return results;
}

function edgeFunctionReadsKey(combinedEdgeCode, key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Match property access, destructuring, bracket notation, or quoted key lookup
    const keyRe = new RegExp(`(?:\\b${escaped}\\b|['"]${escaped}['"])`);
    return keyRe.test(combinedEdgeCode);
}

function detectSpoofingInEdgeFile(content, spoofableFields) {
    const findings = [];
    // Find variables destructured from req.json() or JSON.parse(await req.text())
    const destructureRe = /(?:const|let)\s*\{([^}]+)\}\s*=\s*(?:await\s+req\.json\s*\(\s*\)|JSON\.parse\s*\(\s*await\s+req\.text\s*\(\s*\)\s*\)|body\b|payload\b)/g;
    const taintedVars = new Map(); // varName -> fieldName

    let dm;
    while ((dm = destructureRe.exec(content)) !== null) {
        const parts = dm[1].split(',');
        for (const p of parts) {
            const clean = p.replace(/=.*$/, '').trim();
            const aliasMatch = clean.match(/^([A-Za-z0-9_]+)\s*:\s*([A-Za-z0-9_]+)$/);
            const field = aliasMatch ? aliasMatch[1] : clean;
            const localVar = aliasMatch ? aliasMatch[2] : clean;
            if (spoofableFields.has(field)) {
                taintedVars.set(localVar, field);
            }
        }
    }

    // Also track direct `const body = await req.json()` / `JSON.parse(await req.text())`
    const bodyVarMatch = content.match(/(?:const|let)\s+([A-Za-z0-9_]+)\s*=\s*(?:await\s+req\.json\s*\(\s*\)|JSON\.parse\s*\(\s*await\s+req\.text\s*\(\s*\)\s*\))/);
    const bodyVar = bodyVarMatch ? bodyVarMatch[1] : null;

    // Inspect DB mutation chains (.insert / .update / .rpc)
    const mutationRe = /\.(insert|update|rpc)\s*\([\s\S]{0,400}?(?:;|\n\s*\n)/g;
    let mm;
    while ((mm = mutationRe.exec(content)) !== null) {
        const chain = mm[0];
        const op = mm[1];

        for (const [localVar, field] of taintedVars.entries()) {
            const varRe = new RegExp(`\\b${localVar}\\b`);
            if (!varRe.test(chain)) continue;
            // Check if file guards this variable against authenticated user id
            const guardRe = new RegExp(`\\b${localVar}\\b\\s*(?:!==?|===?)\\s*(?:user\\.id|authUserId|authenticatedUserId|callerId|resolvedUserId)\\b|(?:user\\.id|authUserId|authenticatedUserId|callerId|resolvedUserId)\\s*(?:!==?|===?)\\s*\\b${localVar}\\b`);
            if (guardRe.test(content)) continue;
            findings.push({ field, op });
        }

        if (bodyVar) {
            for (const field of spoofableFields) {
                const accessRe = new RegExp(`\\b${bodyVar}\\.${field}\\b`);
                if (!accessRe.test(chain)) continue;
                const guardRe = new RegExp(`\\b${bodyVar}\\.${field}\\b\\s*(?:!==?|===?)\\s*(?:user\\.id|authUserId|authenticatedUserId|callerId|resolvedUserId)\\b`);
                if (guardRe.test(content)) continue;
                findings.push({ field, op });
            }
        }
    }

    return findings;
}

/**
 * Pure audit function for Client <-> Edge Function contracts and body spoofing.
 */
export function auditEdgeContracts({ clientFiles = [], edgeFiles = [], profile = {} }) {
    const overrides = profile?.overrides || {};
    const baseline = profile?.baseline?.edgeContracts || [];
    const spoofableList = Array.isArray(overrides.spoofableBodyFields) && overrides.spoofableBodyFields.length > 0
        ? overrides.spoofableBodyFields
        : DEFAULT_SPOOFABLE_FIELDS;
    const spoofableFields = new Set(spoofableList);

    const violations = [];
    const baselined = [];

    const record = (rule, key, file, message) => {
        const baselineKey = `${rule}:${key}`;
        const item = { rule, key: baselineKey, file, message };
        if (isBaselineMatch(baseline, baselineKey)) {
            baselined.push(item);
        } else {
            violations.push(item);
        }
    };

    // Group Edge Function files by folder name
    const edgeFnCode = new Map();
    for (const { relPath, content } of edgeFiles) {
        const m = relPath.match(/^supabase\/functions\/([^/]+)\//);
        if (!m || m[1].startsWith('_')) continue;
        const fnName = m[1];
        if (!edgeFnCode.has(fnName)) edgeFnCode.set(fnName, []);
        edgeFnCode.get(fnName).push({ relPath, content });
    }

    // 1 & 2. Client -> Edge Function invocations
    for (const { relPath, content } of clientFiles) {
        if (!content.includes('.functions.invoke')) continue;
        const calls = extractInvocations(content);
        for (const call of calls) {
            const fnFiles = edgeFnCode.get(call.fnName);
            if (!fnFiles) {
                if (!hasIgnoreDirective(content, 'ec-unknown-function')) {
                    record(
                        'EC_UNKNOWN_FUNCTION',
                        `${relPath}:${call.fnName}`,
                        relPath,
                        `Вызов supabase.functions.invoke('${call.fnName}') ссылается на несуществующую Edge Function (нет supabase/functions/${call.fnName}/index.ts).`
                    );
                }
                continue;
            }

            if (Array.isArray(call.bodyKeys) && call.bodyKeys.length > 0 && !hasIgnoreDirective(content, 'ec-body-key')) {
                const combinedEdge = fnFiles.map(f => f.content).join('\n');
                if (hasIgnoreDirective(combinedEdge, 'ec-body-key')) continue;
                for (const key of call.bodyKeys) {
                    if (!edgeFunctionReadsKey(combinedEdge, key)) {
                        record(
                            'EC_BODY_KEY_MISMATCH',
                            `${relPath}:${call.fnName}:${key}`,
                            relPath,
                            `Клиент передаёт поле '${key}' в Edge Function '${call.fnName}', но ни один файл функции его не читает (рассинхрон контракта).`
                        );
                    }
                }
            }
        }
    }

    // 3. Static Spoofing Detector inside Edge Functions
    for (const { relPath, content } of edgeFiles) {
        if (relPath.includes('/_shared/') || hasIgnoreDirective(content, 'ec-spoofing')) continue;
        const findings = detectSpoofingInEdgeFile(content, spoofableFields);
        const seen = new Set();
        for (const f of findings) {
            const dedupeKey = `${relPath}:${f.field}:${f.op}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            record(
                'EC_CLIENT_BODY_SPOOFING',
                dedupeKey,
                relPath,
                `Клиентское поле '${f.field}' из тела запроса попадает в .${f.op}() в '${relPath}' без явной сверки с аутентифицированным user.id (риск спуфинга).`
            );
        }
    }

    const activeKeys = [...baselined, ...violations].map(v => v.key);
    const { staleEntries, duplicateCount } = computeStaleBaseline(baseline, activeKeys);
    return { violations, baselined, staleBaseline: staleEntries, duplicateBaselineCount: duplicateCount };
}

export function verifyEdgeContracts(options = {}) {
    if (process.env.ALLOW_SECURITY_VIOLATIONS === 'true') {
        console.log('🛡️ [Edge Contracts Gate v3] Пропущено флагом ALLOW_SECURITY_VIOLATIONS=true.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const rootDir = options.rootDir || process.cwd();
    const profile = options.profile || loadRepoProfile(rootDir, options.profilePath);
    if (!profile) {
        console.error('🛑 [Edge Contracts Gate v3] Отсутствует .harness/repo-profile.json.');
        return { ok: false, skipped: true, violations: [{ rule: 'PROFILE_MISSING', message: 'Missing .harness/repo-profile.json' }], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const functionsDir = path.join(rootDir, 'supabase', 'functions');
    const srcDir = path.join(rootDir, 'src');
    if (!fs.existsSync(functionsDir) || !fs.existsSync(srcDir)) {
        console.log('✅ [Edge Contracts Gate v3] src/ или supabase/functions/ отсутствуют, проверка пропущена.');
        return { ok: true, skipped: true, violations: [], baselined: [], staleBaseline: [], duplicateBaselineCount: 0 };
    }

    const clientFiles = walkFiles(srcDir, ['.ts', '.tsx'], { ignoreTests: true }).map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));
    const edgeFiles = walkFiles(functionsDir, ['.ts'], { ignoreTests: true }).map(fp => ({
        relPath: path.relative(rootDir, fp).replace(/\\/g, '/'),
        content: fs.readFileSync(fp, 'utf8'),
    }));

    const { violations, baselined, staleBaseline, duplicateBaselineCount } = auditEdgeContracts({
        clientFiles,
        edgeFiles,
        profile,
    });

    if (options.printBaseline) {
        console.log(JSON.stringify(dedupeSorted([...baselined, ...violations].map(v => v.key)), null, 2));
        return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    if (violations.length > 0) {
        console.error('\n' + '='.repeat(74));
        console.error('🛑 [EDGE CONTRACTS & SPOOFING GATE v3] ОБНАРУЖЕНЫ НАРУШЕНИЯ:');
        console.error('='.repeat(74));
        for (const v of violations) {
            console.error(`  ❌ [${v.rule}] ${v.key}`);
            console.error(`     ${v.message}\n`);
        }
        console.error('='.repeat(74) + '\n');
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    const ratchet = checkRatchetHealth('Edge Contracts Gate v3', staleBaseline, duplicateBaselineCount, Boolean(options.strictRatchet));
    if (!ratchet.ok) {
        return { ok: false, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
    }

    console.log(
        `🛡️ [Edge Contracts Gate v3] Проверено ${clientFiles.length} клиентских и ${edgeFiles.length} серверных файлов: 0 новых нарушений (baseline: ${dedupeSorted(baselined.map(v => v.key)).length}).`
    );
    return { ok: true, skipped: false, violations, baselined, staleBaseline, duplicateBaselineCount };
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const profilePath = parseCliFlag(args, '--profile');
    const printBaseline = args.includes('--print-baseline');
    const strictRatchet = args.includes('--strict-ratchet');
    const res = verifyEdgeContracts({ rootDir, profilePath, printBaseline, strictRatchet });
    if (!res.ok) process.exit(1);
}
