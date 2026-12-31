import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';

// 検証は DB に触れる前に行われるため、認証だけを差し替えれば DB なしで 400 を確かめられる
vi.mock('../middleware/auth.js', () => ({
  requireAuth: async (
    c: { set: (k: string, v: unknown) => void },
    next: () => Promise<void>,
  ) => {
    c.set('authUser', { id: 'u', name: 'T' });
    await next();
  },
}));
// POST /contact の検証だけを確かめるため、Better Auth の初期化を避ける
vi.mock('../auth/better-auth.js', () => ({
  auth: { api: { getSession: async () => null } },
}));

const { default: formsRoute } = await import('./forms.js');
const { default: lineChannelsRoute } = await import('./line-channels.js');
const { default: onboardingRoute } = await import('./onboarding.js');
const { default: submissionsRoute } = await import('./submissions.js');
const { default: adminUsersRoute } = await import('./admin/users.js');
const { default: adminContactsRoute } = await import('./admin/contacts.js');
const { default: contactRoute } = await import('./contact.js');

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('tenant', {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'T',
      plan: 'free',
      role: 'admin',
      unlimited: false,
    });
    await next();
  });
  app.route('/forms', formsRoute);
  app.route('/line-channels', lineChannelsRoute);
  app.route('/onboarding', onboardingRoute);
  app.route('/submissions', submissionsRoute);
  app.route('/admin/users', adminUsersRoute);
  app.route('/admin/contacts', adminContactsRoute);
  app.route('/contact', contactRoute);
  return app;
}

function send(method: string, path: string, body: string) {
  return buildApp().request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body,
  });
}

const FORM_ID = '00000000-0000-0000-0000-000000000002';

// q1 の next が steps に無いスキーマ
const danglingNextSchema = {
  startStep: 'q1',
  steps: {
    q1: { type: 'text', prompt: 'p', field: 'f', next: 'does-not-exist' },
    end: { type: 'end', thanks: 't' },
  },
};

describe('リクエストボディの検証', () => {
  it('PATCH /forms/:id は許可値以外の status を 400 で弾く', async () => {
    const res = await send(
      'PATCH',
      `/forms/${FORM_ID}`,
      JSON.stringify({ status: 'foo' }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('status');
  });

  it('PATCH /forms/:id は空の name を 400 で弾く', async () => {
    const res = await send(
      'PATCH',
      `/forms/${FORM_ID}`,
      JSON.stringify({ name: '' }),
    );
    expect(res.status).toBe(400);
  });

  it('PATCH /forms/:id は空白だけの name を 400 で弾く', async () => {
    const res = await send(
      'PATCH',
      `/forms/${FORM_ID}`,
      JSON.stringify({ name: '   ' }),
    );
    expect(res.status).toBe(400);
  });

  it('PATCH /forms/:id は文字列でない triggerKeyword を 400 で弾く', async () => {
    const res = await send(
      'PATCH',
      `/forms/${FORM_ID}`,
      JSON.stringify({ triggerKeyword: 1 }),
    );
    expect(res.status).toBe(400);
  });

  it('POST /forms は UUID でない lineChannelId を 400 で弾く', async () => {
    const res = await send(
      'POST',
      '/forms',
      JSON.stringify({ name: 'n', lineChannelId: 'x', schema: {} }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('lineChannelId');
  });

  it('POST /forms は必須項目の欠落を 400 で弾く', async () => {
    const res = await send('POST', '/forms', JSON.stringify({}));
    expect(res.status).toBe(400);
  });

  it('POST /forms は行き先の無い next を含むスキーマを 400 で弾く', async () => {
    const res = await send(
      'POST',
      '/forms',
      JSON.stringify({
        name: 'n',
        lineChannelId: FORM_ID,
        schema: danglingNextSchema,
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('steps.q1.next');
  });

  it('PATCH /forms/:id は行き先の無い next を含むスキーマを 400 で弾く', async () => {
    const res = await send(
      'PATCH',
      `/forms/${FORM_ID}`,
      JSON.stringify({ schema: danglingNextSchema }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('steps.q1.next');
  });

  it('POST /line-channels は文字列でない項目を 400 で弾く', async () => {
    const res = await send(
      'POST',
      '/line-channels',
      JSON.stringify({
        channelId: 1,
        channelSecret: 's',
        channelAccessToken: 't',
        displayName: 'd',
      }),
    );
    expect(res.status).toBe(400);
  });

  it('POST /onboarding は文字列でない tenantName を 400 で弾く', async () => {
    const res = await send(
      'POST',
      '/onboarding',
      JSON.stringify({ tenantName: 123 }),
    );
    expect(res.status).toBe(400);
  });

  it('POST /onboarding は上限を超える tenantName を 400 で弾く', async () => {
    const res = await send(
      'POST',
      '/onboarding',
      JSON.stringify({ tenantName: 'a'.repeat(101) }),
    );
    expect(res.status).toBe(400);
  });

  it('POST /contact は許可値以外の category を 400 で弾く', async () => {
    const res = await send(
      'POST',
      '/contact',
      JSON.stringify({
        name: 'n',
        email: 'n@example.com',
        category: 'foo',
        subject: 's',
        body: 'b',
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('category is invalid');
  });

  it.each([
    ['name', '', 'name is invalid'],
    ['name', 'a'.repeat(101), 'name is invalid'],
    ['email', 'not-an-email', 'email is invalid'],
    ['email', `${'a'.repeat(189)}@example.com`, 'email is invalid'],
    ['subject', '', 'subject is invalid'],
    ['subject', 'a'.repeat(201), 'subject is invalid'],
    ['body', '', 'body is invalid'],
    ['body', 'a'.repeat(5001), 'body is invalid'],
    ['url', 'a'.repeat(501), 'url is invalid'],
  ])(
    'POST /contact は不正な %s (%j) を 400 で弾く',
    async (key, value, message) => {
      const valid = {
        name: 'n',
        email: 'n@example.com',
        category: 'bug',
        subject: 's',
        body: 'b',
      };
      const res = await send(
        'POST',
        '/contact',
        JSON.stringify({ ...valid, [key]: value }),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toBe(message);
    },
  );

  it('PATCH /admin/contacts/:id は許可値以外の status を 400 で弾く', async () => {
    const res = await send(
      'PATCH',
      `/admin/contacts/${FORM_ID}`,
      JSON.stringify({ status: 'foo' }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('status is invalid');
  });

  it('壊れた JSON は 500 ではなく 400 になる', async () => {
    const res = await send('POST', '/onboarding', '{broken');
    expect(res.status).toBe(400);
  });
});

describe('パスとクエリの ID の検証', () => {
  // UUID の形をしていない ID は、uuid 列との比較で PostgreSQL の 22P02 になる。
  // DB に問い合わせる前に、存在しない ID と同じ 404 を返す。
  it.each([
    ['GET', '/forms/abc'],
    ['PATCH', '/forms/abc'],
    ['DELETE', '/forms/abc'],
    ['DELETE', '/line-channels/abc'],
    ['GET', '/submissions/export?formId=abc'],
    ['GET', '/admin/users/abc'],
    ['GET', '/admin/contacts/abc'],
    ['PATCH', '/admin/contacts/abc'],
  ])('%s %s は 404 を返す', async (method, path) => {
    const body =
      method === 'PATCH' ? JSON.stringify({ status: 'done' }) : undefined;
    const res = await buildApp().request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(404);
  });

  it('GET /submissions/export は formId が無ければ従来どおり 400 を返す', async () => {
    const res = await buildApp().request('/submissions/export');
    expect(res.status).toBe(400);
  });
});
