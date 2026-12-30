import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import postgres from 'postgres';
import { applyErrorHandlers } from './error-handlers.js';

describe('applyErrorHandlers', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  describe('notFound', () => {
    it('returns 404 JSON for unmatched routes', async () => {
      const app = new Hono();
      applyErrorHandlers(app);

      const res = await app.request('/__nonexistent__');

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not Found' });
    });
  });

  describe('onError', () => {
    it('passes HTTPException through using getResponse()', async () => {
      const app = new Hono();
      app.get('/boom', () => {
        throw new HTTPException(401, { message: 'unauthorized' });
      });
      applyErrorHandlers(app);

      const res = await app.request('/boom');

      expect(res.status).toBe(401);
      expect(await res.text()).toBe('unauthorized');
      // HTTPException 経路では console.error は呼ばれない
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('returns generic 500 without leaking stack for unexpected errors', async () => {
      const app = new Hono();
      app.get('/explode', () => {
        throw new Error('SECRET_INTERNAL_INFO');
      });
      applyErrorHandlers(app);

      const res = await app.request('/explode');

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toEqual({ error: 'Internal Server Error' });
      // クライアントレスポンスに内部情報や stack が漏れていない
      expect(JSON.stringify(body)).not.toContain('SECRET_INTERNAL_INFO');
    });

    it('logs unexpected errors with method and path context', async () => {
      const app = new Hono();
      app.post('/api/v1/foo/bar', () => {
        throw new Error('boom');
      });
      applyErrorHandlers(app);

      await app.request('/api/v1/foo/bar', { method: 'POST' });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [message, context] = errorSpy.mock.calls[0];
      expect(message).toBe('Unhandled exception');
      expect(context).toMatchObject({
        method: 'POST',
        path: '/api/v1/foo/bar',
      });
      expect((context as { err: Error }).err).toBeInstanceOf(Error);
      expect((context as { err: Error }).err.message).toBe('boom');
    });

    it.each([
      ['a handler', '/api/v1/forms/123', 'POST /api/v1/forms/:id'],
      // ミドルウェアで失敗しても、その先のハンドラのパターンになる
      ['a middleware', '/api/v1/guarded/123', 'POST /api/v1/guarded/:id'],
      // better-auth のように 1 つのワイルドカードで受ける経路は、パスで区別する
      ['a wildcard route', '/api/auth/sign-in', 'POST /api/auth/sign-in'],
      [
        'a wildcard route with a token in the path',
        '/api/auth/reset-password/secret-path-token',
        'POST /api/auth/reset-password/[REDACTED]',
      ],
      // ハンドラが無いパスは、毎回変わるパスでなくミドルウェアのパターンになる
      [
        'a path without a handler',
        '/api/v1/guarded/123/unknown',
        'POST /api/v1/guarded/*',
      ],
    ])('names the operation of an error in %s', async (_, path, operation) => {
      const fail = () => {
        throw new Error('boom');
      };
      const forms = new Hono().post('/:id', fail);
      const guarded = new Hono().post('/:id', (c) => c.text('ok'));
      const app = new Hono();
      app.route('/api/v1/forms', forms);
      app.use('/api/v1/guarded/*', fail);
      app.route('/api/v1/guarded', guarded);
      app.on(['POST', 'GET'], '/api/auth/*', fail);
      applyErrorHandlers(app);

      await app.request(path, { method: 'POST' });

      expect(errorSpy.mock.calls[0]?.[1]).toMatchObject({ operation });
    });

    it('does not log a token placed in the path', async () => {
      const app = new Hono();
      app.get('/api/auth/reset-password/:token', () => {
        throw new Error('boom');
      });
      applyErrorHandlers(app);

      const res = await app.request(
        '/api/auth/reset-password/secret-path-token?callbackURL=x',
      );

      expect(res.status).toBe(500);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.[1]).toMatchObject({
        path: '/api/auth/reset-password/[REDACTED]',
      });
    });

    it('logs a failed query without its parameter values', async () => {
      const app = new Hono();
      app.post('/api/v1/line-channels', () => {
        throw new DrizzleQueryError(
          'insert into "line_channels" ("channel_secret") values ($1)',
          ['SECRET_MARKER_error_handlers'],
          new postgres.PostgresError({
            code: '23505',
            constraint_name: 'line_channels_channel_id_unique',
          }),
        );
      });
      applyErrorHandlers(app);

      const res = await app.request('/api/v1/line-channels', {
        method: 'POST',
      });

      expect(res.status).toBe(500);
      const output = inspect(errorSpy.mock.calls, {
        depth: null,
        showHidden: true,
      });
      expect(output).not.toContain('SECRET_MARKER_error_handlers');
      expect(output).toContain('line_channels_channel_id_unique');
    });
  });
});
