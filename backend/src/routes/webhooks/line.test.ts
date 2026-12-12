import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';
import app from './line.js';
import * as eventHandler from '../../lib/line/event-handler.js';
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

describe('Line Webhook Route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('processes multiple events sequentially', async () => {
    const handleLineEventSpy = vi.spyOn(eventHandler, 'handleLineEvent');

    // Simulate async processing
    let resolveFirstEvent!: (value: unknown) => void;
    const firstEventPromise = new Promise((resolve) => {
      resolveFirstEvent = resolve;
    });

    handleLineEventSpy.mockImplementation(async (channel, event) => {
      if ((event as { replyToken?: string }).replyToken === 'token-1') {
        await firstEventPromise;
      }
      return Promise.resolve();
    });

    // Create a wrapper Hono app because the router needs the param
    const testApp = new Hono();
    // Simulate setting rawBody which is done by lineSignature in reality, but we mocked it
    testApp.use('*', async (c, next) => {
      c.set(
        'rawBody' as never,
        JSON.stringify({
          destination: 'Utest',
          events: [{ replyToken: 'token-1' }, { replyToken: 'token-2' }],
        }),
      );
      await next();
    });
    testApp.route('/webhooks/line', app);

    const res = await testApp.request('/webhooks/line/test-channel', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        destination: 'Utest',
        events: [{ replyToken: 'token-1' }, { replyToken: 'token-2' }],
      }),
    });

    expect(res.status).toBe(200);

    // 直列処理のため、ブロック中は1回しか呼ばれない
    await vi.waitFor(() => {
      expect(handleLineEventSpy).toHaveBeenCalledTimes(1);
    });

    // The second event should NOT have started processing because the first one is blocked
    expect(handleLineEventSpy).toHaveBeenCalledTimes(1);

    resolveFirstEvent(undefined); // 1件目のブロックを解除
    await vi.waitFor(() => expect(handleLineEventSpy).toHaveBeenCalledTimes(2)); // 解除後に2回目まで進む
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
