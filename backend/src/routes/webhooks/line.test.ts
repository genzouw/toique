import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';
import app from './line.js';
import { handleLineEvent } from '../../lib/line/event-handler.js';
import { logger } from '../../lib/logger.js';
import { Hono } from 'hono';

// Mock dependencies
vi.mock('../../middleware/line-signature.js', () => ({
  lineSignature: async (
    c: import('hono').Context,
    next: import('hono').Next,
  ) => {
    // Set a dummy channel to skip DB check
    c.set('lineChannel', { id: 'test-channel' });
    await next();
  },
}));

vi.mock('../../lib/line/event-handler.js', () => ({
  handleLineEvent: vi.fn(),
}));

const handleLineEventMock = vi.mocked(handleLineEvent);

function replyTokenOf(event: unknown): string | undefined {
  return (event as { replyToken?: string }).replyToken;
}

async function postEvents(
  events: Array<{
    replyToken: string;
    type?: string;
    webhookEventId?: string;
    deliveryContext?: { isRedelivery: boolean };
  }>,
): Promise<Response> {
  const body = JSON.stringify({ destination: 'Utest', events });
  // ルーターが :channelId を受け取れるよう、ラッパーの Hono アプリにマウントする
  const testApp = new Hono();
  // rawBody は本来 lineSignature が設定するが、モックしているためここで設定する
  testApp.use('*', async (c, next) => {
    c.set('rawBody' as never, body);
    await next();
  });
  testApp.route('/webhooks/line', app);

  return testApp.request('/webhooks/line/test-channel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

describe('Line Webhook Route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('responds only after every event has been handled', async () => {
    const handled: string[] = [];
    handleLineEventMock.mockImplementation(async (_channel, event) => {
      // 応答の後に処理を回す実装では、このタイマーが応答より後に発火する
      await new Promise((resolve) => setTimeout(resolve, 0));
      handled.push(replyTokenOf(event) ?? '');
    });

    const res = await postEvents([
      { replyToken: 'token-1' },
      { replyToken: 'token-2' },
    ]);

    expect(res.status).toBe(200);
    expect(handled).toEqual(['token-1', 'token-2']);
  });

  it('handles events sequentially and holds the response until they finish', async () => {
    let releaseFirstEvent!: () => void;
    const firstEventBlocked = new Promise<void>((resolve) => {
      releaseFirstEvent = resolve;
    });
    handleLineEventMock.mockImplementation(async (_channel, event) => {
      if (replyTokenOf(event) === 'token-1') {
        await firstEventBlocked;
      }
    });

    let responded = false;
    const resPromise = postEvents([
      { replyToken: 'token-1' },
      { replyToken: 'token-2' },
    ]).then((res) => {
      responded = true;
      return res;
    });

    await vi.waitFor(() =>
      expect(handleLineEventMock).toHaveBeenCalledTimes(1),
    );
    // 1 件目が終わるまでは、2 件目に進まず応答も返さない
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handleLineEventMock).toHaveBeenCalledTimes(1);
    expect(responded).toBe(false);

    releaseFirstEvent();
    const res = await resPromise;

    expect(res.status).toBe(200);
    expect(handleLineEventMock).toHaveBeenCalledTimes(2);
  });

  it('logs a failed event, handles the rest, and still responds 200', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const handled: string[] = [];
    handleLineEventMock.mockImplementation(async (_channel, event) => {
      const replyToken = replyTokenOf(event) ?? '';
      if (replyToken === 'token-1') {
        throw new Error('handler failed');
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      handled.push(replyToken);
    });

    const res = await postEvents([
      { replyToken: 'token-1', type: 'message' },
      { replyToken: 'token-2', type: 'message' },
    ]);

    expect(res.status).toBe(200);
    expect(handled).toEqual(['token-2']);
    expect(errorSpy).toHaveBeenCalledWith(
      '[line-webhook] event handling failed',
      { operation: 'line-webhook/message', err: expect.any(Error) },
    );
  });

  it('type が文字列でないイベントが失敗しても、後続を処理する', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    handleLineEventMock.mockRejectedValueOnce(new Error('handler failed'));

    const res = await postEvents([
      // toString を持たないため、文字列への変換で TypeError になる値
      { replyToken: 'token-1', type: { toString: null } as unknown as string },
      { replyToken: 'token-2', type: 'message' },
    ]);

    expect(res.status).toBe(200);
    expect(handleLineEventMock).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledWith(
      '[line-webhook] event handling failed',
      { operation: 'line-webhook/unknown', err: expect.any(Error) },
    );
  });

  it('未知の type のイベントの失敗は、処理名を unknown にまとめる', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    handleLineEventMock.mockRejectedValueOnce(new Error('handler failed'));

    await postEvents([{ replyToken: 'token-1', type: 'x1' }]);

    expect(errorSpy).toHaveBeenCalledWith(
      '[line-webhook] event handling failed',
      { operation: 'line-webhook/unknown', err: expect.any(Error) },
    );
  });

  it('skips a redelivered event, logs it, and handles the rest', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const res = await postEvents([
      {
        replyToken: 'token-1',
        type: 'message',
        webhookEventId: 'event-1',
        deliveryContext: { isRedelivery: true },
      },
      { replyToken: 'token-2', deliveryContext: { isRedelivery: false } },
    ]);

    expect(res.status).toBe(200);
    expect(
      handleLineEventMock.mock.calls.map(([, event]) => replyTokenOf(event)),
    ).toEqual(['token-2']);
    expect(warnSpy).toHaveBeenCalledWith(
      '[line-webhook] skipped redelivered event',
      { channelId: 'test-channel', webhookEventId: 'event-1', type: 'message' },
    );
  });

  it('reports failed saves of different event types as separate groups on Cloud Run', async () => {
    vi.stubEnv('K_SERVICE', 'toique-backend');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    handleLineEventMock.mockImplementation(async () => {
      const err = new DrizzleQueryError(
        'insert into "inbound_messages" ("text") values ($1)',
        ['x'],
        new postgres.PostgresError({ code: '08006' }),
      );
      // 本番では、クエリの失敗はライブラリのフレームしか持たない
      err.stack = `Error: ${err.message}\n    at queryWithCache (/app/node_modules/drizzle-orm/pg-core/session.js:41:15)`;
      throw err;
    });

    const res = await postEvents(
      ['message', 'postback', 'unsend'].map((type) => ({
        replyToken: 'token',
        type,
      })),
    );

    expect(res.status).toBe(200);
    const entries = errorSpy.mock.calls.map(
      ([line]) =>
        JSON.parse(line as string) as {
          stack_trace?: string;
          context: { reportLocation: { functionName: string } };
        },
    );
    expect(entries.map((e) => e.context.reportLocation.functionName)).toEqual([
      'line-webhook/message 08006',
      'line-webhook/postback 08006',
      'line-webhook/unsend 08006',
    ]);
    expect(entries.every((e) => e.stack_trace === undefined)).toBe(true);
  });

  it('handles a redelivered unsend event', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const res = await postEvents([
      {
        replyToken: 'token-1',
        type: 'unsend',
        webhookEventId: 'event-1',
        deliveryContext: { isRedelivery: true },
      },
    ]);

    expect(res.status).toBe(200);
    expect(
      handleLineEventMock.mock.calls.map(([, event]) => replyTokenOf(event)),
    ).toEqual(['token-1']);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('logs a failed query in event handling without its parameter values', async () => {
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    // ファイル先頭の import の形に依存せず、モックされたハンドラを取得する
    const { handleLineEvent } = await import('../../lib/line/event-handler.js');
    vi.mocked(handleLineEvent).mockRejectedValueOnce(
      new DrizzleQueryError(
        'insert into "inbound_messages" ("text") values ($1)',
        ['SECRET_MARKER_line_webhook'],
        new postgres.PostgresError({ code: '08006' }),
      ),
    );
    const payload = JSON.stringify({
      destination: 'Utest',
      events: [{ replyToken: 'token-1' }],
    });
    const testApp = new Hono();
    testApp.use('*', async (c, next) => {
      c.set('rawBody' as never, payload);
      await next();
    });
    testApp.route('/webhooks/line', app);

    const res = await testApp.request('/webhooks/line/test-channel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });

    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
    const output = inspect(errorSpy.mock.calls, {
      depth: null,
      showHidden: true,
    });
    expect(output).not.toContain('SECRET_MARKER_line_webhook');
    expect(output).toContain('08006');
  });
});
