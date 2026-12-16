import { execFileSync } from 'child_process';

/**
 * Auto-Learning Rule Synthesizer from Bugfix Commits (`harness:learn --from-commit <sha>`).
 *
 * Leaf module (zero imports from verify-* gates).
 * Inspects `git show <sha>` diff, extracts removed vulnerable line (`-`) and
 * added fixed line (`+`), escapes a safe regex pattern, and produces a ready-to-verify
 * rule candidate with `mustFail` and `mustPass` fixtures.
 */

function escapeRegexLiteral(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slugify(str) {
    return String(str || 'fix')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 36) || 'COMMIT_RULE';
}

/**
 * Pure parser: converts a unified git diff + commit metadata into a learned-rule candidate.
 */
export function synthesizeRuleFromDiff({ sha = 'HEAD', subject = 'Bugfix', diffText = '' }) {
    const lines = diffText.split('\n');
    let currentFile = '';
    let removedLine = '';
    let addedLine = '';

    for (const line of lines) {
        if (line.startsWith('+++ b/')) {
            currentFile = line.slice(6).trim();
            continue;
        }
        if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@ ')) continue;
        if (line.startsWith('-') && !removedLine) {
            const body = line.slice(1).trim();
            if (body.length >= 12 && !body.startsWith('//') && !body.startsWith('*') && !body.startsWith('import ')) {
                removedLine = body;
            }
        } else if (line.startsWith('+') && removedLine && !addedLine) {
            const body = line.slice(1).trim();
            if (body.length >= 8 && body !== removedLine && !body.startsWith('//')) {
                addedLine = body;
            }
        }
        if (removedLine && addedLine) break;
    }

    if (!removedLine) {
        return {
            ok: false,
            error: `В коммите ${sha} не найдено подходящей удалённой уязвимой строки кода для синтеза правила.`,
        };
    }

    const shortSha = String(sha).slice(0, 8);
    const dirPrefix = currentFile.includes('/') ? `${currentFile.split('/').slice(0, 2).join('/')}/` : '';
    const pattern = escapeRegexLiteral(removedLine);
    const safePass = addedLine || `// fixed in ${shortSha}`;

    const rule = {
        id: `LEARNED_${slugify(subject)}_${shortSha.toUpperCase()}`,
        source: `commit:${shortSha}`,
        paths: dirPrefix ? [dirPrefix] : ['src/'],
        pattern,
        flags: 'g',
        message: `Регрессия исправленного бага (${shortSha}): ${subject}`,
        fixtures: {
            mustFail: [removedLine],
            mustPass: [safePass],
        },
    };

    return { ok: true, rule };
}

/**
 * Reads `git show` for `<sha>` and synthesizes a candidate rule.
 */
export function buildRuleCandidateFromCommit(rootDir, sha) {
    const subject = execFileSync('git', ['show', '-s', '--format=%s', sha], {
        cwd: rootDir,
        encoding: 'utf8',
    }).trim();
    const diffText = execFileSync('git', ['show', '--unified=1', '--no-color', '--format=', sha], {
        cwd: rootDir,
        encoding: 'utf8',
    });
    return synthesizeRuleFromDiff({ sha, subject, diffText });
}
