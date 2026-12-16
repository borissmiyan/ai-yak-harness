#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    compileSafeRegex,
    getLearnedRulesPath,
    loadLearnedRules,
    parseCliFlag,
} from './harness/profile-loader.mjs';
import { evaluateLearnedRuleOnContent } from './verify-domain-invariants.mjs';
import { buildRuleCandidateFromCommit } from './harness/learn-from-commit.mjs';

/**
 * Self-Learning Immune Memory CLI (`npm run harness:learn`).
 *
 * Manages `.harness/learned-rules.json` with built-in anti-ReDoS validation
 * and regression fixture verification (every rule MUST prove `mustFail` triggers
 * and `mustPass` passes within a strict latency budget).
 *
 * Commands:
 *   --verify-fixtures   Verify regex safety + all mustFail/mustPass fixtures
 *   --list              Print all active learned rules
 *   --add <json-file>   Validate and append a new rule JSON to learned-rules.json
 */

const MAX_FIXTURE_MS = 50;

/**
 * Validates all rules and their mustFail / mustPass fixtures.
 */
export function verifyLearnedFixtures(learned) {
    const rules = learned?.rules || [];
    const errors = [];

    for (const rule of rules) {
        if (!rule.id || !rule.pattern) {
            errors.push(`Rule missing required 'id' or 'pattern': ${JSON.stringify(rule)}`);
            continue;
        }

        const compiled = compileSafeRegex(rule.pattern, rule.flags || 'g');
        if (compiled.error) {
            errors.push(`[${rule.id}] ${compiled.error}`);
            continue;
        }

        if (rule.requireAlso) {
            const reqCompiled = compileSafeRegex(rule.requireAlso, 'i');
            if (reqCompiled.error) {
                errors.push(`[${rule.id}] requireAlso: ${reqCompiled.error}`);
                continue;
            }
        }

        const fixtures = rule.fixtures || {};
        const mustFail = Array.isArray(fixtures.mustFail) ? fixtures.mustFail : [];
        const mustPass = Array.isArray(fixtures.mustPass) ? fixtures.mustPass : [];

        if (mustFail.length === 0 || mustPass.length === 0) {
            errors.push(`[${rule.id}] Каждое выученное правило обязано иметь минимум 1 mustFail и 1 mustPass фикстуру.`);
            continue;
        }

        for (let i = 0; i < mustFail.length; i++) {
            const start = performance.now();
            const hit = evaluateLearnedRuleOnContent(rule, mustFail[i], 'fixture.ts');
            const elapsed = performance.now() - start;
            if (elapsed > MAX_FIXTURE_MS) {
                errors.push(`[${rule.id}] mustFail[${i}] превысил бюджет времени (${elapsed.toFixed(1)}ms > ${MAX_FIXTURE_MS}ms).`);
            }
            if (!hit) {
                errors.push(`[${rule.id}] mustFail[${i}] НЕ сработало на уязвимом примере!`);
            }
        }

        for (let i = 0; i < mustPass.length; i++) {
            const start = performance.now();
            const hit = evaluateLearnedRuleOnContent(rule, mustPass[i], 'fixture.ts');
            const elapsed = performance.now() - start;
            if (elapsed > MAX_FIXTURE_MS) {
                errors.push(`[${rule.id}] mustPass[${i}] превысил бюджет времени (${elapsed.toFixed(1)}ms > ${MAX_FIXTURE_MS}ms).`);
            }
            if (hit) {
                errors.push(`[${rule.id}] mustPass[${i}] дало ложное срабатывание: ${hit.message}`);
            }
        }
    }

    return { ok: errors.length === 0, errors, ruleCount: rules.length };
}

function runCli() {
    const args = process.argv.slice(2);
    const rootDir = parseCliFlag(args, '--root') ? path.resolve(parseCliFlag(args, '--root')) : process.cwd();
    const rulesPathFlag = parseCliFlag(args, '--rules');
    const learned = loadLearnedRules(rootDir, rulesPathFlag);

    if (args.includes('--list')) {
        console.log(`🧠 [Harness Learn] Активных правил иммунной памяти: ${learned.rules.length}`);
        for (const r of learned.rules) {
            console.log(`  - [${r.id}] (${r.source || 'manual'}) ${r.message}`);
        }
        return;
    }

    const fromCommit = parseCliFlag(args, '--from-commit');
    if (fromCommit) {
        const res = buildRuleCandidateFromCommit(rootDir, fromCommit);
        if (!res.ok) {
            console.error(`🛑 [Harness Learn] ${res.error}`);
            process.exit(1);
        }
        const candidate = { version: learned.version || '2.0', rules: [...learned.rules, res.rule] };
        const check = verifyLearnedFixtures(candidate);
        if (!check.ok) {
            console.error('🛑 [Harness Learn] Сгенерированное правило не прошло проверку фикстур/ReDoS:');
            for (const e of check.errors) console.error(`  ❌ ${e}`);
            process.exit(1);
        }
        if (args.includes('--apply')) {
            const outPath = getLearnedRulesPath(rootDir, rulesPathFlag);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, JSON.stringify(candidate, null, 2) + '\n', 'utf8');
            console.log(`✅ [Harness Learn] Правило ${res.rule.id} добавлено в ${path.relative(rootDir, outPath)}.`);
        } else {
            console.log('🧠 [Harness Learn] Кандидат правила (dry-run; добавьте --apply для записи):');
            console.log(JSON.stringify(res.rule, null, 2));
        }
        return;
    }

    const addFile = parseCliFlag(args, '--add');
    if (addFile) {
        const raw = JSON.parse(fs.readFileSync(path.resolve(rootDir, addFile), 'utf8'));
        const newRules = Array.isArray(raw) ? raw : [raw];
        const candidate = { version: learned.version || '2.0', rules: [...learned.rules, ...newRules] };
        const check = verifyLearnedFixtures(candidate);
        if (!check.ok) {
            console.error('🛑 [Harness Learn] Новое правило не прошло проверку фикстур/ReDoS:');
            for (const e of check.errors) console.error(`  ❌ ${e}`);
            process.exit(1);
        }
        const outPath = getLearnedRulesPath(rootDir, rulesPathFlag);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(candidate, null, 2) + '\n', 'utf8');
        console.log(`✅ [Harness Learn] Добавлено ${newRules.length} правил(а) в ${path.relative(rootDir, outPath)}.`);
        return;
    }

    // Default / --verify-fixtures
    const check = verifyLearnedFixtures(learned);
    if (!check.ok) {
        console.error('\n🛑 [HARNESS LEARN] Провалена проверка иммунной памяти:');
        for (const e of check.errors) console.error(`  ❌ ${e}`);
        process.exit(1);
    }
    console.log(`🧠 [Harness Learn] Все ${check.ruleCount} выученных правил и их mustFail/mustPass фикстуры валидны (0 ошибок).`);
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    runCli();
}
