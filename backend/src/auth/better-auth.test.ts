import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';
import { Hono } from 'hono';
import { auth } from './better-auth.js';
import db from '../db.js';
import { applyErrorHandlers } from '../lib/error-handlers.js';

// better-auth はセッション Cookie の署名を検証してからトークンで DB を引くため、署名付きの値を作る
async function signedCookie(value: string): Promise<string> {
  const { secret } = await auth.$context;
  const signature = createHmac('sha256', secret).update(value).digest('base64');
  return encodeURIComponent(`${value}.${signature}`);
}

const TOKEN = 'SESSION_TOKEN_MARKER_better_auth_test';

function printed(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls
    .map((args) => inspect(args, { depth: null, showHidden: true }))
    .join('\n');
}

function failingQuery(): DrizzleQueryError {
  return new DrizzleQueryError(
    'select "id" from "sessions" where "sessions"."token" = $1',
    [TOKEN],
    new postgres.PostgresError({
      message: 'connection refused',
      code: '08006',
    }),
  );
}

// index.ts と同じ経路（auth.handler → app.onError）を通す
const app = new Hono();
app.on(['POST', 'GET'], '/api/auth/*', (c) => auth.handler(c.req.raw));
applyErrorHandlers(app);

function spyConsole() {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
    (method) => vi.spyOn(console, method).mockImplementation(() => {}),
  );
  return () => spies.map(printed).join('\n');
}

function failSelect(): void {
  vi.spyOn(db, 'select').mockImplementation(() => {
    throw failingQuery();
  });
}

describe('better-auth のログ出力', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('getSession 中にクエリが失敗しても、パラメータの値を出力しない', async () => {
    failSelect();
    const output = spyConsole();

    await auth.api
      .getSession({
        headers: new Headers({
          cookie: `better-auth.session_token=${await signedCookie(TOKEN)}`,
        }),
      })
      .catch(() => {});

    expect(output()).toContain('Failed query');
    expect(output()).not.toContain(TOKEN);
  });

  it('/api/auth/* で APIError 以外の例外が出ても、パラメータの値を出力しない', async () => {
    failSelect();
    const output = spyConsole();

    const res = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'password123' }),
    });

    expect(res.status).toBe(500);
    expect(output()).toContain('Unhandled exception');
    expect(output()).not.toContain('SERVER_ERROR: ');
    expect(output()).not.toContain(TOKEN);
  });

  it('/api/auth/* の 500 の APIError を記録し、パラメータの値は出力しない', async () => {
    failSelect();
    const output = spyConsole();

    const res = await app.request('/api/auth/get-session', {
      headers: {
        cookie: `better-auth.session_token=${await signedCookie(TOKEN)}`,
      },
    });

    expect(res.status).toBe(500);
    expect(output()).toContain('[auth] INTERNAL_SERVER_ERROR');
    expect(output()).not.toContain(TOKEN);
  });
});
