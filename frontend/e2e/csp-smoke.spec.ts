// 公開ページの主要画面を巡回し、以下のいずれかが発生したら失敗とする:
// - CSP 違反を示すコンソールメッセージ (Chromium: "Refused to ..." / "Content Security Policy")
// - CSP 違反レポート受信エンドポイント (`/api/csp-report`) への送信
// - 未捕捉の JS 例外 (pageerror)
//
// Issue #234 で問題視された「Report-Only 期間中に違反が観測されていなかった」
// 構造的弱さを CI 側でも補完するのが目的。
//
// バックエンド (Cloud Run) への接続エラー (ERR_CONNECTION_REFUSED) は CI 環境では
// 不可避なので意図的に無視する。実物の backend につなぐ E2E と、認証が要る画面の操作の確認は
// e2e/app/ (playwright.app.config.ts) が受け持つ。認証が要る画面の CSP は検査していない。

import { test, expect, type ConsoleMessage } from '@playwright/test';
import { PUBLIC_ROUTES } from './public-routes';

// Chromium が CSP 違反時に出力するコンソールメッセージのパターン。
// 例: "Refused to load the script 'https://...' because it violates the following Content Security Policy directive: ..."
// Report-Only モードの場合は "[Report Only] " プレフィックスが付くため、^ アンカーは付けない。
//
// 完全な文言は Chromium のバージョンで微妙に変わりうるため、`Refused to ${verb}` の verb のみで
// マッチする弱結合な形に保つ。verb の一覧は Chromium の CSP 違反メッセージ実装を参照:
// - load: <script> / <link> / <img> / subresource 読み込み拒否
// - execute: inline script / eval() 拒否
// - apply: inline style 拒否
// - connect: fetch / XHR / WebSocket / EventSource 拒否
// - frame: <frame> / <iframe> の navigation 拒否
// - create: Worker / SharedWorker / Trusted Types 拒否
const CSP_VIOLATION_PATTERNS: RegExp[] = [
  /Content Security Policy/i,
  /Refused to (load|execute|apply|connect|frame|create)/i,
];

const isCspViolationMessage = (msg: ConsoleMessage): boolean => {
  if (msg.type() !== 'error') return false;
  const text = msg.text();
  return CSP_VIOLATION_PATTERNS.some((p) => p.test(text));
};

for (const path of PUBLIC_ROUTES) {
  test(`公開ページが CSP 違反を発生させない: ${path}`, async ({ page }) => {
    const cspConsoleMessages: string[] = [];
    const pageErrors: Error[] = [];
    const cspReportRequests: string[] = [];

    page.on('console', (msg) => {
      if (isCspViolationMessage(msg)) {
        cspConsoleMessages.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err);
    });
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname === '/api/csp-report') {
        cspReportRequests.push(req.method() + ' ' + req.url());
      }
    });

    // `networkidle` は Playwright 公式で DISCOURAGED だが、CSP 違反は subresource
    // 読み込み時に発生するため一定のネットワーク完了待ちが必要。flaky 化したり
    // SSE/WebSocket 接続が増えてタイムアウトする場合は、`domcontentloaded` +
    // 短い grace period か、CDP 経由 `Network.loadingFailed` (blockedReason: csp)
    // 直接観測への置き換えを検討する。
    // eslint-disable-next-line playwright/no-networkidle
    const response = await page.goto(path, { waitUntil: 'networkidle' });
    expect(response, `no response for ${path}`).not.toBeNull();
    expect(response!.status(), `HTTP status for ${path}`).toBeLessThan(400);

    expect(
      cspConsoleMessages,
      `CSP violation console messages on ${path}:\n${cspConsoleMessages.join('\n')}`,
    ).toEqual([]);
    expect(
      pageErrors.map((e) => e.message),
      `unhandled page errors on ${path}`,
    ).toEqual([]);
    // エラーバウンダリが受け止めた描画中の例外は pageerror に出ないため、案内の有無で検出する
    await expect(page.getByTestId('render-error-fallback')).toHaveCount(0);
    expect(
      cspReportRequests,
      `CSP report requests fired on ${path}:\n${cspReportRequests.join('\n')}`,
    ).toEqual([]);
  });
}

// 再設定・メール確認の URL はクエリにトークンを持つため、`_headers` で Referer をオリジンに限っている。
// `/*` の値と連結されていないことも確かめるため、完全一致で比較する。
for (const path of ['/reset-password', '/verify-email']) {
  test(`トークン付き URL の画面は Referer をオリジンに限る: ${path}`, async ({
    request,
  }) => {
    const response = await request.get(`${path}?token=dummy`);
    expect(response.headers()['referrer-policy']).toBe('origin');
    expect(response.headers()['content-security-policy']).toBeTruthy();
  });
}
