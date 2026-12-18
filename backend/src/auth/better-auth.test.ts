import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';
import { auth } from './better-auth.js';
import db from '../db.js';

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

describe('better-auth のログ出力', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('getSession 中にクエリが失敗しても、パラメータの値を出力しない', async () => {
    vi.spyOn(db, 'select').mockImplementation(() => {
      throw failingQuery();
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await auth.api
      .getSession({
        headers: new Headers({
          cookie: `better-auth.session_token=${await signedCookie(TOKEN)}`,
        }),
      })
      .catch(() => {});

    expect(error).toHaveBeenCalled();
    expect(printed(error)).not.toContain(TOKEN);
  });

  it('onAPIError.onError に渡った DrizzleQueryError の値を出力しない', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onError = auth.options.onAPIError?.onError;
    expect(onError).toBeDefined();

    // message が "table" を含むため、既定の onError なら message の文字列だけが記録される
    void onError?.(failingQuery());

    expect(error).toHaveBeenCalled();
    expect(printed(error)).not.toContain(TOKEN);
  });
});
