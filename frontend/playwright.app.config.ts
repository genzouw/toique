// ログイン後の画面を、実物の backend・PostgreSQL・Mailpit につないで動かす E2E の設定。
// 公開ページの CSP を検査する playwright.config.ts とは、API の接続先と配信方法が違うため分ける。
// 本番の _headers は connect-src を本番の API に限るので、_headers を読まない vite preview で配信する。
import { randomUUID } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

const FRONTEND_URL = 'http://localhost:5173';
const BACKEND_URL = 'http://localhost:3000';

export default defineConfig({
  testDir: './e2e/app',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }]]
    : [['list']],
  use: { baseURL: FRONTEND_URL, trace: 'on-first-retry' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      // DATABASE_URL は実行時の環境変数から引き継ぐ
      command: 'bun src/index.ts',
      cwd: '../backend',
      url: `${BACKEND_URL}/health`,
      // 失敗の原因を追えるように、backend のアクセスログも出力する
      stdout: 'pipe',
      reuseExistingServer: !process.env.CI,
      env: {
        NODE_ENV: 'test',
        PORT: '3000',
        CORS_ORIGIN: FRONTEND_URL,
        MAIL_DRIVER: 'smtp',
        MAIL_FROM: 'noreply@example.com',
        SMTP_HOST: 'localhost',
        SMTP_PORT: '1025',
        // 起動に必須。Stripe へは接続しないので使い捨ての値にする
        STRIPE_SECRET_KEY: randomUUID(),
      },
    },
    {
      command: 'bunx vite build && bunx vite preview --port 5173 --strictPort',
      url: FRONTEND_URL,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { VITE_API_URL: BACKEND_URL },
    },
  ],
});
