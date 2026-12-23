/**
 * Extended Date/Timezone & Multi-Currency Safety Checks (AI Yak Harness v9).
 *
 * 1. DATE_UTC_SLICE_CALENDAR: detects `new Date(y, m, ...).toISOString()` and
 *    `new Date('YYYY-MM-DD')` (UTC midnight shift bug) in financial/form/date files.
 * 2. DATE_SETMONTH_WITHOUT_CLAMP: detects `.setMonth(` / `.setFullYear(` without
 *    month-length clamping (`Math.min` / `daysInMonth` / `lastDay` / `endOfMonth`).
 * 3. FIN_SUM_WITHOUT_CURRENCY_CONVERSION: detects `.reduce((..., x) => ... + x.amount`
 *    into `displayCurrency` / `defaultCurrency` without currency conversion or grouping.
 */

import { stripCommentsStringAware } from './ui-craft-layout.mjs';

const DATE_CONSTRUCT_ISO_RE = /\bnew\s+Date\s*\(\s*[^)]*,[^)]*\)\s*\.toISOString\s*\(/;
const DATE_ONLY_STRING_RE = /\bnew\s+Date\s*\(\s*['"]\d{4}-\d{2}-\d{2}['"]\s*\)/;
const SET_MONTH_OR_YEAR_RE = /\.(?:setMonth|setFullYear)\s*\(/;
const CLAMP_GUARD_RE = /\b(?:Math\.min|daysInMonth|lastDay|endOfMonth|getDaysInMonth)\b/i;

const AMOUNT_REDUCE_RE = /\.reduce\s*\(\s*\([^)]*\)\s*=>[^;]*\b(?:amount|Amount)\b/;
const DISPLAY_CURRENCY_RE = /\b(?:displayCurrency|defaultCurrency|baseCurrency|targetCurrency)\b/;
const CURRENCY_CONVERT_RE = /\b(?:convertCurrency|convertAmount|convertTo|toBaseCurrency|exchangeRate|getRate|rates\[|byCurrency|groupByCurrency)\b/;

export function auditDateAndCurrencyExt({ relPath, content, isFinancial, profile, hasIgnoreDirective, record }) {
    const clean = stripCommentsStringAware(content);
    const lines = clean.split('\n');

    const isFormOrDateFile = /(?:Form|Date|Calendar|Recurring|Schedule|Budget|Savings|Smart)/i.test(relPath);

    if ((isFinancial || isFormOrDateFile) && !hasIgnoreDirective(content, 'date-utc')) {
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (DATE_CONSTRUCT_ISO_RE.test(line)) {
                record(
                    'DATE_UTC_SLICE_CALENDAR',
                    'date_ctor_iso',
                    relPath,
                    `В '${relPath}:${i + 1}' new Date(y, m, ...).toISOString() сдвигает локальную дату в UTC (риск ±1 день/месяц).`
                );
            }
            if (DATE_ONLY_STRING_RE.test(line)) {
                record(
                    'DATE_UTC_SLICE_CALENDAR',
                    'date_only_string',
                    relPath,
                    `В '${relPath}:${i + 1}' new Date('YYYY-MM-DD') парсится как UTC полночь и сдвигается на -1 день в западных таймзонах.`
                );
            }
        }
    }

    if ((isFinancial || isFormOrDateFile) && !hasIgnoreDirective(content, 'date-clamp')) {
        for (let i = 0; i < lines.length; i++) {
            if (SET_MONTH_OR_YEAR_RE.test(lines[i])) {
                const windowText = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 6)).join('\n');
                if (!CLAMP_GUARD_RE.test(windowText)) {
                    record(
                        'DATE_SETMONTH_WITHOUT_CLAMP',
                        'set_month_unclamped',
                        relPath,
                        `В '${relPath}:${i + 1}' вызов .setMonth/.setFullYear без clamping к длине месяца (31 янв → 3 мар).`
                    );
                }
            }
        }
    }

    const multiCurrency = profile?.overrides?.multiCurrency !== false;
    if (
        multiCurrency &&
        !hasIgnoreDirective(content, 'currency-conversion') &&
        DISPLAY_CURRENCY_RE.test(clean) &&
        AMOUNT_REDUCE_RE.test(clean) &&
        !CURRENCY_CONVERT_RE.test(clean)
    ) {
        record(
            'FIN_SUM_WITHOUT_CURRENCY_CONVERSION',
            'unconverted_amount_sum',
            relPath,
            `В '${relPath}' суммируются поля .amount при использовании displayCurrency/defaultCurrency, но без convertCurrency или группировки по currency.`
        );
    }

    // 4. FIN_UNROUNDED_BALANCE_WRITE: arithmetic balance/current_amount updates written to Dexie
    // must round to cents (`Math.round(... * 100) / 100` or `roundMoney` / `toFixed`) to avoid IEEE-754 drift.
    if (isFinancial && !hasIgnoreDirective(content, 'balance-rounding')) {
        const balanceUpdateRe = /db\.\w+\.update\s*\(/;
        const currentAmtMathRe = /\bcurrent_amount\b[\s\S]{0,120}[+-]\s*[a-zA-Z0-9_]+/;
        const roundingGuardRe = /\b(?:Math\.round|roundMoney|toFixed)\b/;
        for (let i = 0; i < lines.length; i++) {
            if (!balanceUpdateRe.test(lines[i])) continue;
            const windowText = lines.slice(Math.max(0, i - 10), Math.min(lines.length, i + 4)).join('\n');
            if (currentAmtMathRe.test(windowText) && !roundingGuardRe.test(windowText)) {
                record(
                    'FIN_UNROUNDED_BALANCE_WRITE',
                    `unrounded_balance:${i + 1}`,
                    relPath,
                    `В '${relPath}:${i + 1}' запись арифметически вычисленного current_amount в Dexie без округления до центов (Math.round(x * 100) / 100) — риск дрейфа 1.42e-14.`
                );
            }
        }
    }
}
