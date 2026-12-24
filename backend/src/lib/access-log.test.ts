import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { accessLog, loggablePath } from './access-log.js';

function buildApp(lines: string[]) {
  const app = new Hono();
  app.use(
    '*',
    accessLog((line) => lines.push(line)),
  );
  app.get('/api/auth/verify-email', (c) => c.text('ok'));
  app.get('/api/auth/reset-password/:token', (c) => c.text('ok'));
  return app;
}

describe('accessLog', () => {
  it('does not log the query string of verify-email requests', async () => {
    const lines: string[] = [];
    const res = await buildApp(lines).request(
      '/api/auth/verify-email?token=secret-token-value&callbackURL=https%3A%2F%2Fx.example',
    );

    expect(res.status).toBe(200);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('<-- GET /api/auth/verify-email');
    expect(lines[1]).toMatch(/^--> GET \/api\/auth\/verify-email 200 \d+ms$/);
    expect(lines.join('\n')).not.toContain('secret-token-value');
  });

  it('does not log a token placed in the path', async () => {
    const lines: string[] = [];
    await buildApp(lines).request('/api/auth/reset-password/secret-path-token');

    expect(lines[0]).toBe('<-- GET /api/auth/reset-password/[REDACTED]');
    expect(lines.join('\n')).not.toContain('secret-path-token');
  });

  it('does not decode the path, so a request cannot forge log lines', async () => {
    const lines: string[] = [];
    await buildApp(lines).request('/a%0Ab');

    expect(lines[0]).toBe('<-- GET /a%0Ab');
  });

  it('logs the status of the response', async () => {
    const lines: string[] = [];
    await buildApp(lines).request('/not-found');

    expect(lines[1]).toMatch(/^--> GET \/not-found 404 \d+ms$/);
  });
});

describe('loggablePath', () => {
  it('keeps paths without a token as they are', () => {
    expect(loggablePath('/api/v1/forms')).toBe('/api/v1/forms');
    expect(loggablePath('/api/auth/reset-password')).toBe(
      '/api/auth/reset-password',
    );
  });
});
