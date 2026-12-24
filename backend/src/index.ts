import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { serve } from '@hono/node-server';
import { sql } from './db.js';
import { auth } from './auth/better-auth.js';
import { requireOperator, requireTenant } from './middleware/auth.js';
import lineWebhook from './routes/webhooks/line.js';
import stripeWebhook from './routes/webhooks/stripe.js';
import billing from './routes/billing.js';
import lineChannels from './routes/line-channels.js';
import messages from './routes/messages.js';
import onboarding from './routes/onboarding.js';
import forms from './routes/forms.js';
import submissions from './routes/submissions.js';
import usage from './routes/usage.js';
import contact from './routes/contact.js';
import verifyEmail from './routes/verify-email.js';
import adminContacts from './routes/admin/contacts.js';
import adminMe from './routes/admin/me.js';
import adminUsers from './routes/admin/users.js';
import { logger as appLogger } from './lib/logger.js';
import { securityHeadersConfig } from './lib/security-headers.js';
import { allowedOrigins } from './lib/frontend-origin.js';
import { applyCsrfMiddleware } from './lib/csrf-middleware.js';
import { applyErrorHandlers } from './lib/error-handlers.js';
import { accessLog } from './lib/access-log.js';

const app = new Hono({ strict: false });

// 全リクエストをログ出力 (method / path / status / duration)。クエリ文字列は出さない
// ロガーを最外層に配置し、後続ミドルウェア（secureHeaders など）の処理時間も含めて計測する
app.use('*', accessLog(console.log));

// セキュリティヘッダーを付与
app.use('*', secureHeaders(securityHeadersConfig));

// CSRF 保護 (詳細・適用範囲は lib/csrf-middleware.ts のコメント参照)
applyCsrfMiddleware(app);

app.use(
  '/api/*',
  cors({
    origin: (origin) => (allowedOrigins.includes(origin) ? origin : null),
    credentials: true,
  }),
);

app.get('/health', async (c) => {
  const [row] = await sql`SELECT now()`;
  if (!row) throw new Error('SELECT now() returned no row');
  return c.json({ status: 'ok', time: row.now });
});

// Better Auth endpoints
app.on(['POST', 'GET'], '/api/auth/*', (c) => auth.handler(c.req.raw));

// 公開エンドポイント (外部プラットフォームから呼ばれる)
app.route('/webhooks/line', lineWebhook);
app.route('/webhooks/stripe', stripeWebhook);

// Onboarding (認証必須、テナント未登録でも可)
app.route('/api/v1/onboarding', onboarding);

// 管理API (認証 + テナント必須)
app.use('/api/v1/line-channels/*', requireTenant);
app.route('/api/v1/line-channels', lineChannels);

app.use('/api/v1/messages/*', requireTenant);
app.route('/api/v1/messages', messages);

app.use('/api/v1/forms/*', requireTenant);
app.route('/api/v1/forms', forms);

app.use('/api/v1/submissions/*', requireTenant);
app.route('/api/v1/submissions', submissions);

app.use('/api/v1/usage', requireTenant);
app.route('/api/v1/usage', usage);

app.use('/api/v1/billing/*', requireTenant);
app.route('/api/v1/billing', billing);

// 公開フォーム送信 (誰でもPOST可、レート制限+ハニーポット)
app.route('/api/v1/contact', contact);

// メールアドレスの検証 (未ログインで呼ぶ。検証トークンで本人を確かめる)
app.route('/api/v1/verify-email', verifyEmail);

// 運営者限定API (URLプレフィックスで一括ガード)
app.use('/api/v1/admin/*', requireOperator);
app.route('/api/v1/admin/me', adminMe);
app.route('/api/v1/admin/contacts', adminContacts);
app.route('/api/v1/admin/users', adminUsers);

applyErrorHandlers(app);

const port = Number(process.env.PORT) || 3000;

// Bun ランタイム (本番 Cloud Run: `bun dist/index.js`) は default export の
// `{ fetch, port }` を検出して自動的に listen する。`@hono/node-server` の serve()
// を同時に呼ぶと両者が同じポートを listen し EADDRINUSE で起動失敗する。
// Node.js ランタイム (ローカル `tsx watch`) でのみ serve() を呼ぶ。
const isBunRuntime =
  typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

if (!isBunRuntime) {
  serve({ fetch: app.fetch, port }, () => {
    appLogger.info(`Toique backend listening on :${port}`);
  });
} else {
  appLogger.info(`Toique backend (Bun) listening on :${port}`);
}

// Bun.serve の idleTimeout は既定で 10 秒で、超えると処理の途中でも接続が切られる。
// LINE Webhook はイベントを直列に処理してから応答するため、返信の時間切れが重なると 10 秒を超える。
// この指定は Bun で動かすときの全ルートに効く。
export default Object.assign(app, { port, idleTimeout: 60 });
