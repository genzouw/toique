import { test, expect, type APIRequestContext } from '@playwright/test';

const MAILPIT_URL = 'http://localhost:8025';

// 確認メールの本文から、フロントエンドの確認用リンクを取り出す。
async function findVerificationLink(
  request: APIRequestContext,
  email: string,
): Promise<string> {
  let link = '';
  await expect
    .poll(async () => {
      const found = await request.get(`${MAILPIT_URL}/api/v1/search`, {
        params: { query: `to:"${email}"` },
      });
      const { messages } = (await found.json()) as {
        messages: { ID: string }[];
      };
      const id = messages[0]?.ID;
      if (!id) return '';
      const mail = await request.get(`${MAILPIT_URL}/api/v1/message/${id}`);
      const { Text } = (await mail.json()) as { Text: string };
      link = /http:\/\/localhost:5173\/\S+/.exec(Text)?.[0] ?? '';
      return link;
    })
    .not.toBe('');
  return link;
}

test('新規登録からチャネルの登録までを画面の操作だけで終えられる', async ({
  page,
  request,
}) => {
  const email = `e2e-${crypto.randomUUID()}@example.com`;
  const password = crypto.randomUUID();

  await page.goto('/signup');
  await page.getByLabel('お名前').fill('E2E');
  await page.getByLabel('メールアドレス').fill(email);
  await page.getByRole('textbox', { name: /^パスワード/ }).fill(password);
  await page.getByRole('button', { name: 'アカウント登録' }).click();
  await expect(page).toHaveURL(/\/verify-email-sent$/);

  await page.goto(await findVerificationLink(request, email));
  await expect(
    page.getByText('メールアドレスの確認が完了しました'),
  ).toBeVisible();

  await page.goto('/login');
  await page.getByLabel('メールアドレス').fill(email);
  await page.getByRole('textbox', { name: /^パスワード/ }).fill(password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();

  // テナントが無い利用者は /onboarding へ移る
  await page.getByLabel('組織名').fill('E2E 株式会社');
  await page.getByRole('button', { name: '組織を作成して開始' }).click();
  await expect(
    page.getByRole('heading', { name: 'ダッシュボード' }),
  ).toBeVisible();

  const channelId = String(Date.now());
  await page.goto('/channels');
  await page.getByLabel('表示名').fill('E2E チャネル');
  await page.getByLabel('Channel ID').fill(channelId);
  await page.getByLabel('Channel Secret').fill('dummy');
  await page.getByLabel('Channel Access Token').fill('dummy');
  await page.getByRole('button', { name: 'チャネルを登録' }).click();
  await expect(page.getByText(`Channel ID: ${channelId}`)).toBeVisible();

  await page.reload();
  await expect(page.getByText(`Channel ID: ${channelId}`)).toBeVisible();
});
