import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@hono/node-server', () => ({ serve: vi.fn() }));
vi.mock('./lib/stripe.js', () => ({ stripe: {}, STRIPE_PRO_PRICE_ID: '' }));
vi.mock('./auth/better-auth.js', () => ({
  auth: { handler: async () => new Response(null, { status: 200 }) },
}));

// index.ts は読み込み時の console.log をアクセスログの出力先として渡すため、読み込みより前に差し替える
const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
const { default: app } = await import('./index.js');

describe('アクセスログ', () => {
  beforeEach(() => {
    logSpy.mockClear();
  });

  it.each([
    [
      '/api/auth/verify-email?token=secret-token-value',
      '/api/auth/verify-email',
    ],
    [
      '/api/auth/reset-password/secret-token-value',
      '/api/auth/reset-password/[REDACTED]',
    ],
  ])('GET %s のトークンを出力しない', async (path, logged) => {
    const res = await app.request(path);

    expect(res.status).toBe(200);
    expect(logSpy.mock.calls).toEqual([
      [`<-- GET ${logged}`],
      [expect.stringMatching(/^--> GET .+ 200 \d+ms$/)],
    ]);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(
      'secret-token-value',
    );
  });
});
