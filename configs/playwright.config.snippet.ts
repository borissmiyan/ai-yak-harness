/**
 * 🎭 AAA Playwright Configuration Snippet (Desktop + Mobile + Strict Error Backlog)
 *
 * Вставьте эти настройки в ваш playwright.config.ts:
 *
 * import { defineConfig, devices } from '@playwright/test';
 *
 * export default defineConfig({
 *   testDir: './e2e',
 *   globalSetup: './e2e/global-setup.ts',
 *   timeout: 60_000,
 *   use: {
 *     baseURL: process.env.BASE_URL || 'http://localhost:5174',
 *     trace: 'retain-on-failure',
 *     screenshot: 'only-on-failure',
 *     video: 'retain-on-failure',
 *   },
 *   projects: [
 *     {
 *       name: 'chromium',
 *       use: {
 *         ...devices['Desktop Chrome'],
 *         viewport: { width: 1440, height: 900 },
 *       },
 *     },
 *     {
 *       name: 'mobile-chromium',
 *       use: {
 *         ...devices['Pixel 7'],
 *       },
 *     },
 *   ],
 *   webServer: {
 *     command: 'npm run dev',
 *     url: 'http://localhost:5174', // укажите dev port вашего проекта
 *     reuseExistingServer: true,
 *     timeout: 30_000,
 *   },
 * });
 */
