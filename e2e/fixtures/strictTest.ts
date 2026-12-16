// e2e/fixtures/strictTest.ts

import path from 'node:path';
import process from 'node:process';
import { test as base, expect, type Page, type TestInfo } from '@playwright/test';
import {
    appendErrorsToBacklog,
    type CapturedRuntimeError,
    type ErrorCategory,
} from './errorBacklogLogger';

export interface ErrorAllowance {
    offline?: boolean;
    allowBlankScreen?: boolean;
    expectedStatuses?: number[];
    expectedConsolePatterns?: RegExp[];
    expectedToastPatterns?: RegExp[];
    expectedDialogPatterns?: RegExp[];
}

export interface ErrorGuardController {
    allowErrors: (allowance: ErrorAllowance) => void;
    clearAllowances: () => void;
    getCapturedErrors: () => CapturedRuntimeError[];
}

interface DomErrorRecord {
    category: 'toast' | 'error-boundary';
    message: string;
    route: string;
    timestamp: string;
}

const OFFLINE_NETWORK_PATTERN =
    /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_FAILED|Failed to fetch|NetworkError|Load failed|WebSocket|net::ERR_/i;

function isBenignNavigationAbort(errorText: string | undefined): boolean {
    if (!errorText) return false;
    return errorText.includes('net::ERR_ABORTED');
}

function getSafeRoute(page: Page): string {
    try {
        return page.url() || 'unknown';
    } catch {
        return 'closed-page';
    }
}

export const test = base.extend<{ errorGuard: ErrorGuardController }>({
    errorGuard: [
        async ({ page }, use, testInfo: TestInfo) => {
            const rawErrors: CapturedRuntimeError[] = [];
            let allowance: ErrorAllowance = {};

            const projectName = testInfo.project.name || 'default';
            const testFile = path.relative(process.cwd(), testInfo.file);

            const pushError = (category: ErrorCategory, message: string, details?: string) => {
                rawErrors.push({
                    timestamp: new Date().toISOString(),
                    project: projectName,
                    testFile,
                    testTitle: testInfo.title,
                    route: getSafeRoute(page),
                    category,
                    message,
                    details,
                });
            };

            // Observe transient UI error toasts (often auto-dismissing) & ErrorBoundary fallbacks
            await page.addInitScript(() => {
                const win = window as unknown as {
                    __e2eDomErrors?: Array<{ category: string; message: string; route: string; timestamp: string }>;
                    __e2eSeenKeys?: Set<string>;
                };
                win.__e2eDomErrors = [];
                win.__e2eSeenKeys = new Set<string>();

                const TOAST_SELECTOR = '[data-toast-type="error"], [data-sonner-toast][data-type="error"], [data-error-toast="true"]';
                const BOUNDARY_SELECTOR = '[data-testid="error-boundary-fallback"], [data-error-boundary="true"]';

                const recordNode = (el: Element) => {
                    const isErrorToast = el.matches(TOAST_SELECTOR);
                    const isBoundary = el.matches(BOUNDARY_SELECTOR);
                    const category: 'toast' | 'error-boundary' | null = isBoundary
                        ? 'error-boundary'
                        : isErrorToast
                          ? 'toast'
                          : null;
                    if (!category) return;

                    const text = (el.textContent || '').trim().slice(0, 400) || category;
                    const dedupeKey = `${category}:${text}`;
                    if (win.__e2eSeenKeys?.has(dedupeKey)) return;
                    win.__e2eSeenKeys?.add(dedupeKey);

                    win.__e2eDomErrors?.push({
                        category,
                        message: text,
                        route: window.location.pathname + window.location.search,
                        timestamp: new Date().toISOString(),
                    });
                };

                const scanRoot = (node: Node) => {
                    if (!(node instanceof Element)) return;
                    recordNode(node);
                    node.querySelectorAll(`${TOAST_SELECTOR}, ${BOUNDARY_SELECTOR}`).forEach(recordNode);
                };

                const observer = new MutationObserver((mutations) => {
                    for (const mutation of mutations) {
                        mutation.addedNodes.forEach(scanRoot);
                    }
                });

                const start = () => {
                    if (document.body) {
                        scanRoot(document.body);
                        observer.observe(document.body, { childList: true, subtree: true });
                    } else {
                        window.addEventListener(
                            'DOMContentLoaded',
                            () => {
                                if (document.body) {
                                    scanRoot(document.body);
                                    observer.observe(document.body, { childList: true, subtree: true });
                                }
                            },
                            { once: true }
                        );
                    }
                };
                start();
            });

            const onPageError = (err: Error) => {
                pushError('pageerror', err.message || String(err), err.stack);
            };

            const onConsole = (msg: import('@playwright/test').ConsoleMessage) => {
                if (msg.type() !== 'error') return;
                const text = msg.text();
                if (allowance.offline && OFFLINE_NETWORK_PATTERN.test(text)) return;
                if (allowance.expectedConsolePatterns?.some((re) => re.test(text))) return;
                pushError('console', text);
            };

            const onRequestFailed = (req: import('@playwright/test').Request) => {
                const failureText = req.failure()?.errorText || 'Request failed';
                if (isBenignNavigationAbort(failureText)) return;
                if (allowance.offline && OFFLINE_NETWORK_PATTERN.test(failureText)) return;
                pushError('requestfailed', `${req.method()} ${req.url()}`, failureText);
            };

            const onResponse = (res: import('@playwright/test').Response) => {
                const status = res.status();
                if (status < 400) return;
                if (allowance.expectedStatuses?.includes(status)) return;
                if (allowance.offline && status >= 500) return;
                pushError('http', `HTTP ${status} ${res.request().method()} ${res.url()}`);
            };

            const onDialog = async (dialog: import('@playwright/test').Dialog) => {
                const msg = `${dialog.type()}: ${dialog.message()}`;
                const allowed = allowance.expectedDialogPatterns?.some((re) => re.test(msg));
                await dialog.dismiss().catch(() => undefined);
                if (!allowed) {
                    pushError('dialog', `Unexpected browser dialog: ${msg}`);
                }
            };

            page.on('pageerror', onPageError);
            page.on('console', onConsole);
            page.on('requestfailed', onRequestFailed);
            page.on('response', onResponse);
            page.on('dialog', onDialog);

            const isEntryAllowed = (entry: CapturedRuntimeError): boolean => {
                if (entry.category === 'toast') {
                    if (allowance.expectedToastPatterns?.some((re) => re.test(entry.message))) {
                        return true;
                    }
                    if (allowance.offline && /offline|internet|network/i.test(entry.message)) {
                        return true;
                    }
                }
                if (entry.category === 'console') {
                    if (allowance.offline && OFFLINE_NETWORK_PATTERN.test(entry.message)) return true;
                    if (allowance.expectedConsolePatterns?.some((re) => re.test(entry.message))) return true;
                }
                return false;
            };

            const controller: ErrorGuardController = {
                allowErrors: (next) => {
                    allowance = { ...allowance, ...next };
                },
                clearAllowances: () => {
                    allowance = {};
                },
                getCapturedErrors: () => [...rawErrors],
            };

            await use(controller);

            page.off('pageerror', onPageError);
            page.off('console', onConsole);
            page.off('requestfailed', onRequestFailed);
            page.off('response', onResponse);
            page.off('dialog', onDialog);

            // Drain DOM-captured errors + detect accidental white screens
            try {
                const domAudit = await page.evaluate(() => {
                    const win = window as unknown as { __e2eDomErrors?: DomErrorRecord[] };
                    const bodyText = (document.body?.innerText || '').trim();
                    return {
                        domErrors: Array.isArray(win.__e2eDomErrors) ? win.__e2eDomErrors : [],
                        isBlank: bodyText.length === 0 && window.location.href !== 'about:blank',
                    };
                });
                for (const domErr of domAudit.domErrors) {
                    rawErrors.push({
                        timestamp: domErr.timestamp,
                        project: projectName,
                        testFile,
                        testTitle: testInfo.title,
                        route: domErr.route || getSafeRoute(page),
                        category: domErr.category,
                        message: domErr.message,
                    });
                }
                if (domAudit.isBlank && !allowance.allowBlankScreen) {
                    pushError('blank-screen', `Page rendered a blank white screen with 0 visible text characters at ${getSafeRoute(page)}`);
                }
            } catch {
                // Page may already be closed after crash; runtime listeners captured prior errors
            }

            const actionableErrors = rawErrors.filter((entry) => !isEntryAllowed(entry));
            const testFailed = testInfo.status !== testInfo.expectedStatus;

            if (testFailed && actionableErrors.length === 0 && testInfo.error) {
                actionableErrors.push({
                    timestamp: new Date().toISOString(),
                    project: projectName,
                    testFile,
                    testTitle: testInfo.title,
                    route: getSafeRoute(page),
                    category: 'test-failure',
                    message: testInfo.error.message || 'Test assertion failed',
                    details: testInfo.error.stack,
                });
            }

            if (actionableErrors.length > 0) {
                const shotPath = testInfo.outputPath('error-backlog-failure.png');
                await page.screenshot({ path: shotPath, fullPage: true }).catch(() => undefined);
                const withShot = actionableErrors.map((e) => ({
                    ...e,
                    screenshotPath: path.relative(process.cwd(), shotPath),
                }));
                appendErrorsToBacklog(withShot);

                if (!testFailed) {
                    const formatted = actionableErrors
                        .map((e) => `[${e.category.toUpperCase()}] ${e.message}${e.details ? `\n  ${e.details.split('\n')[0]}` : ''}`)
                        .join('\n');
                    throw new Error(
                        `Strict E2E Error Guard caught ${actionableErrors.length} runtime error(s) (logged to test-results/E2E_ERROR_BACKLOG.md):\n${formatted}`
                    );
                }
            }
        },
        { auto: true },
    ],
});

export async function assertNoBrokenUiText(
    page: Page,
    i18nNamespaces: string[] = ['common', 'auth', 'settings', 'forms', 'admin', 'dashboard', 'errors']
): Promise<void> {
    const broken = await page.evaluate((namespaces) => {
        const bodyText = document.body?.innerText || '';
        const issues: string[] = [];

        if (/\bNaN\b/.test(bodyText)) issues.push('Found "NaN" in UI text');
        if (/\bInfinity\b/.test(bodyText)) issues.push('Found "Infinity" in UI text');
        if (/\bundefined\b/.test(bodyText)) issues.push('Found literal "undefined" in UI text');
        if (/\[object Object\]/.test(bodyText)) issues.push('Found "[object Object]" in UI text');

        if (namespaces.length > 0) {
            const keyPattern = new RegExp(`\\b(${namespaces.join('|')})\\.[a-zA-Z0-9_]+\\b`, 'g');
            const rawKeys = (bodyText.match(keyPattern) || []).filter((match) => {
                return !/\.(com|sk|org|net|io|png|jpg|jpeg|webp|pdf|svg|mp4|webm)$/i.test(match);
            });
            if (rawKeys.length > 0) {
                issues.push(`Raw i18n keys: ${[...new Set(rawKeys)].join(', ')}`);
            }
        }

        return issues;
    }, i18nNamespaces);

    expect(broken, `Broken UI text detected: ${broken.join(' | ')}`).toEqual([]);
}

export async function assertNoHorizontalOverflow(page: Page): Promise<void> {
    const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
    }));
    expect(
        metrics.scrollWidth,
        `Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
    ).toBeLessThanOrEqual(metrics.innerWidth + 2);
}

export async function assertNoBrokenImages(page: Page): Promise<void> {
    const brokenImages = await page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll('img'));
        return imgs
            .filter((img) => {
                const style = window.getComputedStyle(img);
                if (style.display === 'none' || style.visibility === 'hidden') return false;
                return img.complete && img.naturalWidth === 0 && Boolean(img.getAttribute('src'));
            })
            .map((img) => img.getAttribute('src') || '(no src)');
    });
    expect(brokenImages, `Broken images detected: ${brokenImages.join(', ')}`).toEqual([]);
}

export { expect };
export type { Page, Locator } from '@playwright/test';
