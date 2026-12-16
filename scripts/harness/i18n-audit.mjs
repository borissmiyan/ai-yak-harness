/**
 * Full Static `t('...')` Coverage & Dead Locale Key Auditor (AI Yak Harness v6).
 *
 * Leaf module (zero imports from verify-* gates).
 * - Infers default namespaces from `useTranslation('ns')` or `useTranslation(['ns1', 'ns2'])`.
 * - Validates every static `t('ns:key')` and `t('key')` call against loaded locale maps.
 * - Computes unused/dead locale keys for optional `--report-unused` diagnostics.
 */

const PLURAL_SUFFIXES = ['_one', '_few', '_many', '_other', '_zero', '_two'];

function stripPlural(k) {
    for (const suf of PLURAL_SUFFIXES) {
        if (k.endsWith(suf)) return k.slice(0, -suf.length);
    }
    return k;
}

/**
 * Extracts default namespace(s) declared via `useTranslation(...)` in a file.
 */
export function extractFileNamespaces(content) {
    const namespaces = [];
    const singleRe = /\buseTranslation\s*\(\s*['"]([a-zA-Z0-9_-]+)['"]/g;
    let m;
    while ((m = singleRe.exec(content)) !== null) {
        namespaces.push(m[1]);
    }
    const arrayRe = /\buseTranslation\s*\(\s*\[([^\]]+)\]/g;
    while ((m = arrayRe.exec(content)) !== null) {
        const strRe = /['"]([a-zA-Z0-9_-]+)['"]/g;
        let sm;
        while ((sm = strRe.exec(m[1])) !== null) {
            namespaces.push(sm[1]);
        }
    }
    return namespaces;
}

/**
 * Extracts static string keys passed to `t('...')` or `i18n.t('...')`.
 * Ignores template literals with `${...}` and non-key literals.
 */
export function extractStaticTCalls(content) {
    const keys = [];
    const tCallRe = /(?:^|[^A-Za-z0-9_$.]|\bi18n\.)t\s*\(\s*(['"])([a-zA-Z0-9_.:-]+)\1(\s*,\s*(?:['"`]|[^)]*\bdefaultValue\s*:))?/gm;
    let m;
    while ((m = tCallRe.exec(content)) !== null) {
        const rawKey = m[2];
        const hasFallback = Boolean(m[3]);
        if (!rawKey || rawKey.startsWith('.') || rawKey.endsWith('.') || rawKey.endsWith(':')) continue;
        if (rawKey.length < 2 || /^\d+$/.test(rawKey)) continue;
        keys.push({ rawKey, hasFallback });
    }
    return keys;
}

/**
 * Extracts dynamic template literal prefixes passed to `t(\`prefix.${var}\`)` or `t(\`ns:prefix_${var}\`)`.
 */
export function extractDynamicTPrefixes(content) {
    const prefixes = [];
    const dynRe = /(?:^|[^A-Za-z0-9_$.]|\bi18n\.)t\s*\(\s*`([a-zA-Z0-9_.:-]+)\$\{[^`]*`(\s*,\s*(?:['"`]|[^)]*\bdefaultValue\s*:))?/gm;
    let m;
    while ((m = dynRe.exec(content)) !== null) {
        const prefix = m[1];
        const hasFallback = Boolean(m[2]);
        if (hasFallback) continue;
        if (!prefix || prefix.length < 3) continue;
        if (!(prefix.endsWith('.') || prefix.endsWith('_') || prefix.endsWith(':'))) continue;
        prefixes.push(prefix);
    }
    return prefixes;
}

function prefixExistsInLocale(nsMap, rawPrefix, fileNamespaces) {
    if (rawPrefix.includes(':')) {
        const [ns, ...rest] = rawPrefix.split(':');
        const kp = rest.join(':');
        const set = nsMap.get(ns);
        if (!set) return false;
        for (const k of set) {
            if (k.startsWith(kp)) return true;
        }
        return false;
    }
    const checkSet = (set) => {
        if (!set) return false;
        for (const k of set) {
            if (k.startsWith(rawPrefix)) return true;
        }
        return false;
    };
    if (fileNamespaces.length > 0) {
        for (const ns of fileNamespaces) {
            if (checkSet(nsMap.get(ns))) return true;
        }
        if (checkSet(nsMap.get('common')) || checkSet(nsMap.get('translation'))) return true;
        return false;
    }
    for (const set of nsMap.values()) {
        if (checkSet(set)) return true;
    }
    return false;
}

function keyExistsInLocale(nsMap, rawKey, fileNamespaces) {
    if (rawKey.includes(':')) {
        const [ns, ...rest] = rawKey.split(':');
        const k = rest.join(':');
        return Boolean(nsMap.get(ns)?.has(k));
    }
    if (fileNamespaces.length > 0) {
        for (const ns of fileNamespaces) {
            if (nsMap.get(ns)?.has(rawKey)) return true;
        }
        if (nsMap.get('common')?.has(rawKey) || nsMap.get('translation')?.has(rawKey)) return true;
        return false;
    }
    for (const keySet of nsMap.values()) {
        if (keySet.has(rawKey)) return true;
    }
    return false;
}

/**
 * Audits all static `t('...')` calls across `{ relPath, content }[]` against `localeKeyMap`.
 */
export function auditAllTCalls(files, localeKeyMap) {
    const findings = [];
    const referencedKeys = new Set();
    if (!localeKeyMap || localeKeyMap.size === 0) {
        return { findings, referencedKeys };
    }

    for (const { relPath, content } of files) {
        if (/\/\/\s*harness-ignore:\s*i18n-key/i.test(content)) continue;
        const fileNamespaces = extractFileNamespaces(content);
        const calls = extractStaticTCalls(content);
        for (const { rawKey, hasFallback } of calls) {
            referencedKeys.add(rawKey);
            if (!rawKey.includes(':') && fileNamespaces.length > 0) {
                for (const ns of fileNamespaces) referencedKeys.add(`${ns}:${rawKey}`);
            }
            if (hasFallback) continue;
            for (const [lang, nsMap] of localeKeyMap.entries()) {
                if (!keyExistsInLocale(nsMap, rawKey, fileNamespaces)) {
                    findings.push({
                        rule: 'I18N_MISSING_KEY',
                        target: `${lang}:${rawKey}`,
                        file: relPath,
                        message: `Ключ перевода '${rawKey}' (в '${relPath}') отсутствует в локали '${lang}'.`,
                    });
                }
            }
        }
        const dynPrefixes = extractDynamicTPrefixes(content);
        for (const rawPrefix of dynPrefixes) {
            for (const [lang, nsMap] of localeKeyMap.entries()) {
                if (!prefixExistsInLocale(nsMap, rawPrefix, fileNamespaces)) {
                    findings.push({
                        rule: 'I18N_DYNAMIC_PREFIX_MISSING',
                        target: `${lang}:${rawPrefix}*`,
                        file: relPath,
                        message: `Динамический префикс перевода '${rawPrefix}*' (в '${relPath}') не имеет ни одного ключа в локали '${lang}'.`,
                    });
                }
            }
        }
    }

    return { findings, referencedKeys };
}

/**
 * Computes locale keys never statically referenced in `src/` (informational).
 */
export function findUnusedLocaleKeys(localeKeyMap, referencedKeys) {
    const unused = [];
    const langs = Array.from(localeKeyMap.keys()).sort();
    if (langs.length === 0) return unused;
    const primary = localeKeyMap.get(langs[0]);
    for (const [ns, keys] of primary.entries()) {
        const seenBase = new Set();
        for (const k of keys) {
            const base = stripPlural(k);
            if (seenBase.has(base)) continue;
            seenBase.add(base);
            const namespaced = `${ns}:${base}`;
            if (!referencedKeys.has(namespaced) && !referencedKeys.has(base)) {
                unused.push(namespaced);
            }
        }
    }
    return unused.sort();
}
