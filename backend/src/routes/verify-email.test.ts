import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { createEmailVerificationToken } from 'better-auth/api';
import { auth } from '../auth/better-auth.js';
import db from '../db.js';
import { accessLog } from '../lib/access-log.js';
import { applyErrorHandlers } from '../lib/error-handlers.js';
import { users } from '../schema.js';
import verifyEmailRoute from './verify-email.js';

const EMAIL = 'verify-email-route@example.com';

let lines: string[];
let app: Hono;

function post(body: unknown) {
  return app.request('/api/v1/verify-email', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function createToken(expiresIn: number): Promise<string> {
  const { secret } = await auth.$context;
  return createEmailVerificationToken(secret, EMAIL, undefined, expiresIn);
}

async function isVerified(): Promise<boolean | undefined> {
  const [user] = await db
    .select({ emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.email, EMAIL));
  return user?.emailVerified;
}

describe('POST /api/v1/verify-email', () => {
  beforeEach(async () => {
    lines = [];
    app = new Hono();
    app.use(
      '*',
      accessLog((line) => lines.push(line)),
    );
    app.route('/api/v1/verify-email', verifyEmailRoute);
    applyErrorHandlers(app);

    await db.delete(users).where(eq(users.email, EMAIL));
    await db
      .insert(users)
      .values({ name: 'Test', email: EMAIL, emailVerified: false });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(users).where(eq(users.email, EMAIL));
  });

  it('本文のトークンでメールアドレスを検証し、アクセスログにトークンを残さない', async () => {
    const token = await createToken(3600);

    const res = await post({ token });

    expect(res.status).toBe(200);
    expect(await isVerified()).toBe(true);
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toContain(token);
  });

  it('同じトークンを 2 回送っても成功を返す', async () => {
    const token = await createToken(3600);

    await post({ token });
    const res = await post({ token });

    expect(res.status).toBe(200);
  });

  it('期限切れのトークンは 401 と TOKEN_EXPIRED を返し、検証しない', async () => {
    const res = await post({ token: await createToken(-1) });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'TOKEN_EXPIRED' });
    expect(await isVerified()).toBe(false);
  });

  it('不正なトークンは 401 と INVALID_TOKEN を返す', async () => {
    const res = await post({ token: 'not-a-jwt' });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it.each([{}, { token: '' }, { token: 1 }])(
    'トークンが無いか文字列でない本文 %j は 400 を返す',
    async (body) => {
      expect((await post(body)).status).toBe(400);
    },
  );
});
