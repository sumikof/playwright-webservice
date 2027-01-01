import { defineConfig } from '@playwright/test'

const executablePath = process.env.PW_CHROMIUM

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://localhost:4173',
    viewport: { width: 1920, height: 960 }, deviceScaleFactor: process.env.SHOT ? 2 : 1, timezoneId: 'Asia/Tokyo',
    permissions: ['clipboard-read', 'clipboard-write'],
    trace: 'retain-on-failure', screenshot: 'only-on-failure',
    // 言語の設定がない端末では、ブラウザーが日本語のファイル名を download に替える
    launchOptions: { env: { ...process.env as Record<string, string>, LC_ALL: 'C.UTF-8' }, ...(executablePath && { executablePath }) },
  },
  projects: [
    { name: 'setup', testMatch: 'login.setup.ts' },
    { name: 'ui', testMatch: '*.spec.ts', dependencies: ['setup'], use: { storageState: 'test-results/.auth/tester.json' } },
  ],
  webServer: { command: 'npx tsx --conditions=development apps/server/scripts/e2e-server.ts', url: 'http://localhost:4173/readyz', reuseExistingServer: false },
})
