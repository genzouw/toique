import { test, expect } from '@playwright/test';

// `Mermaid.test.tsx` は mermaid を mock しており、描画に失敗しても図が空になるだけで
// 例外は出ない。mermaid の更新で図が消えたことを検出できるよう、実描画のラベルを確かめる。
// ラベルの 1 行が <tspan> 1 つになるため、`<br>` 以外の位置で改行されると行の一覧が変わる。
test('ヘルプのチャネル接続フロー図がラベル付きで描画される', async ({
  page,
}) => {
  await page.goto('/help');

  const diagram = page.locator('#channel svg[id^="mermaid-"]');
  await expect(diagram).toBeVisible();
  await expect(diagram.locator('text tspan')).toHaveText([
    'LINE Official Account Manager',
    'でアカウント作成',
    'Messaging APIを利用する設定',
    '＋プロバイダー／チャネル作成',
    'OAMで',
    'Channel ID／Channel secret取得',
    'LINE Developers Consoleで',
    'Channel access token発行',
    'Toiqueに',
    'チャネル情報を登録',
    'LINE Developers Consoleで',
    'Webhook URLを設定',
  ]);
  // v13 の `default` テーマは文字が 14px になる。v12 までと同じ `classic` の大きさを確かめる。
  await expect(diagram.locator('text').first()).toHaveCSS('font-size', '16px');
});
