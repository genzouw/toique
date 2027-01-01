import { test, expect } from '@playwright/test';

// `Mermaid.test.tsx` は mermaid を mock しており、描画に失敗しても図が空になるだけで
// 例外は出ない。mermaid の更新で図が消えたことを検出できるよう、実描画のラベルを確かめる。
// ラベルは折り返し位置で分割されるため、1 行に収まる語だけを照合する。
test('ヘルプのチャネル接続フロー図がラベル付きで描画される', async ({
  page,
}) => {
  await page.goto('/help');

  const diagram = page.locator('#channel svg[id^="mermaid-"]');
  await expect(diagram).toBeVisible();
  for (const label of [
    'アカウント作成',
    'チャネル作成',
    'Channel ID',
    'token発行',
    'チャネル情報を登録',
    'Webhook URL',
  ]) {
    await expect(diagram).toContainText(label);
  }
});
