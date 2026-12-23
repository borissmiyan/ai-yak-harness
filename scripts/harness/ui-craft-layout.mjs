/**
 * UI Craft Layout & Mobile Hygiene Helpers (AI Yak Harness v9).
 *
 * String-aware comment stripping and brace-balanced JSX tag scanning
 * to detect mobile layout, touch-target, inline token, and chart-touch issues
 * without regex false-splits on `onClick={() => ...}`.
 */

export function stripCommentsStringAware(code) {
    let out = '';
    let i = 0;
    const n = code.length;
    while (i < n) {
        const ch = code[i];
        const next = i + 1 < n ? code[i + 1] : '';
        if (ch === '{' && next === '/' && code[i + 2] === '*') {
            const end = code.indexOf('*/}', i + 3);
            if (end === -1) break;
            for (let k = i; k < end + 3; k++) if (code[k] === '\n') out += '\n';
            i = end + 3;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < n && code[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i + 1 < n && !(code[i] === '*' && code[i + 1] === '/')) {
                if (code[i] === '\n') out += '\n';
                i++;
            }
            i += 2;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const q = ch;
            out += ch;
            i++;
            while (i < n) {
                if (code[i] === '\\') {
                    out += code[i] + (code[i + 1] || '');
                    i += 2;
                    continue;
                }
                out += code[i];
                if (code[i] === q) {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

/**
 * Brace-balanced, quote-aware JSX opening tag scanner.
 * Yields `{ tagName, attrs, selfClosing, openEnd, start }`.
 */
export function scanJsxOpenTags(code) {
    const tags = [];
    let i = 0;
    const n = code.length;
    while (i < n) {
        const lt = code.indexOf('<', i);
        if (lt === -1) break;
        const afterLt = code[lt + 1];
        if (!afterLt || !/[A-Za-z]/.test(afterLt)) {
            i = lt + 1;
            continue;
        }
        let nameEnd = lt + 1;
        while (nameEnd < n && /[A-Za-z0-9._-]/.test(code[nameEnd])) nameEnd++;
        const tagName = code.slice(lt + 1, nameEnd);
        let j = nameEnd;
        let braceDepth = 0;
        let inS = false, inD = false, inT = false;
        let openEnd = -1;
        while (j < n) {
            const ch = code[j];
            const prev = code[j - 1];
            if (inS) { if (ch === "'" && prev !== '\\') inS = false; j++; continue; }
            if (inD) { if (ch === '"' && prev !== '\\') inD = false; j++; continue; }
            if (inT) { if (ch === '`' && prev !== '\\') inT = false; j++; continue; }
            if (ch === "'") { inS = true; j++; continue; }
            if (ch === '"') { inD = true; j++; continue; }
            if (ch === '`') { inT = true; j++; continue; }
            if (ch === '{') braceDepth++;
            else if (ch === '}' && braceDepth > 0) braceDepth--;
            else if (ch === '>' && braceDepth === 0) {
                openEnd = j;
                break;
            }
            j++;
        }
        if (openEnd === -1) {
            i = lt + 1;
            continue;
        }
        const rawAttrs = code.slice(nameEnd, openEnd);
        const selfClosing = rawAttrs.trimEnd().endsWith('/');
        tags.push({ tagName, attrs: rawAttrs, selfClosing, start: lt, openEnd });
        i = openEnd + 1;
    }
    return tags;
}

const TAILWIND_TOKEN_COLOR_RE = /\b(?:color|backgroundColor)\s*:\s*['"]([a-z]+-[a-z0-9-]+)['"]/g;
const CSS_VALID_COLOR_FN_RE = /^(?:oklch|color-mix|rgb|rgba|hsl|hsla|var|linear-gradient|radial-gradient|conic-gradient)\b/i;
const CSS_VALID_KEYWORDS = new Set(['sans-serif', 'serif', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-monospace', 'currentcolor', 'transparent', 'inherit', 'initial', 'unset', 'none', 'auto']);

const TINY_TOUCH_CLASS_RE = /(?:^|[\s"'`])(?:p-0|p-0\.5|p-1|p-1\.5|px-1|py-1|w-[456]|h-[456]|size-[456])(?=$|[\s"'`])/;
const SAFE_TOUCH_TARGET_RE = /(?:^|[\s"'`])(?:min-h-\[44px\]|min-w-\[44px\]|min-h-11|min-w-11|h-11|w-11|size-11|touch-target)(?=$|[\s"'`])/;

export function hasNonResponsiveFixedVh(noComments) {
    const classStrRe = /\bclassName\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\}|\{([^}]+)\})/g;
    const vhRe = /(^|[\s"'`])((?:[a-z0-9-]+:)*)(?:h|max-h|min-h)-(?:screen|\[\d+vh\])(?=$|[\s"'`])/g;
    let cm;
    while ((cm = classStrRe.exec(noComments)) !== null) {
        const str = cm[1] || cm[2] || cm[3] || cm[4] || '';
        vhRe.lastIndex = 0;
        let vm;
        while ((vm = vhRe.exec(str)) !== null) {
            const prefixes = vm[2] || '';
            if (/(?:^|:)(?:md|lg|xl|2xl):/.test(prefixes)) continue;
            return true;
        }
    }
    return false;
}

export function auditUiCraftLayout({ relPath, content, noComments, hasIgnoreDirective, record }) {
    const tags = scanJsxOpenTags(noComments);

    // 1. UI_SCROLL_MISSING_MIN_H_0 & UI_FLEX_MISSING_MIN_W_0
    if (!hasIgnoreDirective(content, 'flex-scroll-bounds')) {
        for (const t of tags) {
            const classMatch = /\bclassName\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\})/.exec(t.attrs);
            if (!classMatch) continue;
            const cls = classMatch[1] || classMatch[2] || classMatch[3] || '';
            const tokens = cls.split(/\s+/).filter(Boolean);
            const hasFlex1 = tokens.includes('flex-1') || tokens.includes('grow');

            if (
                hasFlex1 &&
                (tokens.includes('overflow-y-auto') || tokens.includes('overflow-auto')) &&
                !tokens.includes('min-h-0') &&
                !tokens.some(tk => tk.startsWith('max-h-'))
            ) {
                record(
                    'UI_SCROLL_MISSING_MIN_H_0',
                    `scroll_${t.tagName}`,
                    relPath,
                    `В '${relPath}' элемент <${t.tagName}> использует flex-1 + overflow-y-auto без min-h-0 (в шторках/модалках скролл может не работать и обрезать CTA).`
                );
            }

            if (hasFlex1 && !tokens.includes('min-w-0')) {
                const isInput = t.tagName === 'input' || t.tagName === 'textarea';
                const isTruncatedText = tokens.includes('truncate') || tokens.includes('text-ellipsis') || tokens.includes('overflow-hidden');
                const isDivider = tokens.includes('h-px') || tokens.includes('h-[1px]');
                if ((isInput || isTruncatedText) && !isDivider) {
                    record(
                        'UI_FLEX_MISSING_MIN_W_0',
                        `flex_${t.tagName}`,
                        relPath,
                        `В '${relPath}' элемент <${t.tagName}> использует flex-1 без min-w-0 — на ширине 375px контент может вызвать горизонтальный overflow.`
                    );
                }
            }
        }
    }

    // 2. UI_TOUCH_TARGET_TOO_SMALL (icon-only <button> with tiny padding/size and no 44px min)
    if (!hasIgnoreDirective(content, 'touch-target')) {
        for (const t of tags) {
            if (t.tagName !== 'button' || t.selfClosing) continue;
            const closeIdx = noComments.indexOf('</button>', t.openEnd + 1);
            if (closeIdx === -1) continue;
            const inner = noComments.slice(t.openEnd + 1, closeIdx).trim();
            if (!/^<[A-Z][A-Za-z0-9]*\b[^<>]*\/>$/.test(inner)) continue;
            if (TINY_TOUCH_CLASS_RE.test(t.attrs) && !SAFE_TOUCH_TARGET_RE.test(t.attrs)) {
                record(
                    'UI_TOUCH_TARGET_TOO_SMALL',
                    'icon_button_touch',
                    relPath,
                    `Файл '${relPath}' содержит иконочную <button> с мелким тач-таргетом (p-1/w-4/h-4) без min-h-[44px]/min-w-[44px].`
                );
                break;
            }
        }
    }

    // 3. UI_INLINE_TAILWIND_TOKEN
    if (!hasIgnoreDirective(content, 'inline-tailwind-token')) {
        TAILWIND_TOKEN_COLOR_RE.lastIndex = 0;
        let tm;
        while ((tm = TAILWIND_TOKEN_COLOR_RE.exec(noComments)) !== null) {
            const val = tm[1];
            if (CSS_VALID_KEYWORDS.has(val.toLowerCase()) || CSS_VALID_COLOR_FN_RE.test(val)) continue;
            record(
                'UI_INLINE_TAILWIND_TOKEN',
                `token_${val}`,
                relPath,
                `Файл '${relPath}' передаёт Tailwind-токен '${val}' в inline style color/backgroundColor вместо CSS-переменной var(--...).`
            );
            break;
        }
    }

    // 4. UI_CHART_MOUSE_ONLY
    if (/(?:chart|renderer|graph)/i.test(relPath) && !hasIgnoreDirective(content, 'chart-touch')) {
        const hasSvgOrChart = /<svg\b|<ResponsiveContainer\b/.test(noComments);
        const hasMouse = /\bonMouse(?:Move|Enter)\s*=/.test(noComments);
        const hasTouch = /\bonTouch(?:Start|Move)\s*=/.test(noComments);
        if (hasSvgOrChart && hasMouse && !hasTouch) {
            record(
                'UI_CHART_MOUSE_ONLY',
                'mouse_only_chart',
                relPath,
                `График '${relPath}' обрабатывает только onMouseMove/onMouseEnter без onTouchStart/onTouchMove (не работает на тач-экранах).`
            );
        }
    }

    // 5. UI_SPRINGSHEET_SCROLL_OVERFLOW (nested flex-1 overflow-y-auto + max-h-*dvh without min-h-0 inside SpringSheet)
    if (/<SpringSheet\b/.test(noComments) && !hasIgnoreDirective(content, 'springsheet-scroll')) {
        for (const t of tags) {
            if (/\bflex-1\b/.test(t.attrs) && /\boverflow-y-auto\b/.test(t.attrs) && /\bmax-h-\[[^\]]*d?vh\]/.test(t.attrs) && !/\bmin-h-0\b/.test(t.attrs)) {
                record(
                    'UI_SPRINGSHEET_SCROLL_OVERFLOW',
                    'springsheet_nested_scroll',
                    relPath,
                    `Файл '${relPath}' использует flex-1 + overflow-y-auto + max-h-*vh без min-h-0 внутри SpringSheet (нижний контент обрезается).`
                );
                break;
            }
        }
    }
}
