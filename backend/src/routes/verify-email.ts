import { Hono } from 'hono';
import { z } from 'zod';
import { auth } from '../auth/better-auth.js';
import { jsonBody } from '../lib/validation.js';

const app = new Hono();

const verifyEmailBody = z.object({ token: z.string().min(1) });

/**
 * メールアドレスの検証
 * POST /api/v1/verify-email
 *
 * better-auth の GET /api/auth/verify-email はトークンをクエリで受け取るため、ブラウザから直接呼ぶと
 * トークンが Cloud Run のリクエストログに残る。本文で受け取り、プロセス内で better-auth に渡す。
 * auth.api.verifyEmail() でなく auth.handler() を通すのは、better-auth のレート制限と
 * エラー応答（`{ code, message }`）をそのまま使うため。
 */
app.post('/', jsonBody(verifyEmailBody), (c) => {
  const url = new URL('/api/auth/verify-email', c.req.url);
  url.searchParams.set('token', c.req.valid('json').token);

  // 本文を持たない GET にするため、本文についてのヘッダーは引き継がない
  const headers = new Headers(c.req.raw.headers);
  headers.delete('content-type');
  headers.delete('content-length');

  return auth.handler(new Request(url, { headers }));
});

export default app;
