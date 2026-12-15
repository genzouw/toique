import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import db from '../db.js';
import { lineChannels, tenants } from '../schema.js';
import lineChannelsRoute from './line-channels.js';

const TEST_CHANNEL_ID = 'crud-test-channel';
let tenantId: string;

function buildApp(currentTenantId = tenantId) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('tenant', {
      id: currentTenantId,
      name: 'Test Tenant',
      plan: 'free',
      role: 'admin',
      unlimited: false,
    });
    c.set('authUser', {
      id: '00000000-0000-0000-0000-000000000000',
      email: 't@t.test',
      name: 'Test',
    });
    await next();
  });
  app.route('/api/v1/line-channels', lineChannelsRoute);
  return app;
}

describe('line-channels routes', () => {
  beforeEach(async () => {
    const [t] = await db
      .insert(tenants)
      .values({ name: 'Test Tenant' })
      .returning({ id: tenants.id });
    tenantId = t!.id;
  });

  afterEach(async () => {
    // cascade で line_channels も消える
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it('POST creates a channel scoped to tenant', async () => {
    const app = buildApp();
    const res = await app.request('/api/v1/line-channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's',
        channelAccessToken: 't',
        displayName: 'Test Brand',
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.channelId).toBe(TEST_CHANNEL_ID);
    expect(body.tenantId).toBe(tenantId);
    expect(body).not.toHaveProperty('channelSecret');
    expect(body).not.toHaveProperty('channelAccessToken');
  });

  it('GET returns only channels for the current tenant', async () => {
    const app = buildApp();
    await app.request('/api/v1/line-channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's',
        channelAccessToken: 't',
        displayName: 'Test Brand',
      }),
    });
    const res = await app.request('/api/v1/line-channels');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body.length).toBe(1);
    expect(body[0]!.channelId).toBe(TEST_CHANNEL_ID);
    expect(body[0]!.tenantId).toBe(tenantId);
    expect(body[0]).not.toHaveProperty('channelSecret');
    expect(body[0]).not.toHaveProperty('channelAccessToken');
  });

  it('POST は他のテナントで登録済みの channelId を 409 で返し、2 件目を作らない', async () => {
    // channel_id はテナントをまたいで UNIQUE。同じ公式アカウントを別の組織が先に登録している場面
    const [other] = await db
      .insert(tenants)
      .values({ name: 'Other Tenant' })
      .returning({ id: tenants.id });
    const otherTenantId = other!.id;
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's',
        channelAccessToken: 't',
        displayName: 'Test Brand',
      }),
    };
    try {
      const first = await buildApp(otherTenantId).request(
        '/api/v1/line-channels',
        init,
      );
      expect(first.status).toBe(201);

      const res = await buildApp().request('/api/v1/line-channels', init);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'この LINE チャネルはすでに登録されています',
      });

      const rows = await db
        .select({ tenantId: lineChannels.tenantId })
        .from(lineChannels)
        .where(eq(lineChannels.channelId, TEST_CHANNEL_ID));
      expect(rows).toEqual([{ tenantId: otherTenantId }]);
    } finally {
      await db.delete(tenants).where(eq(tenants.id, otherTenantId));
    }
  });

  async function createChannel() {
    const res = await buildApp().request('/api/v1/line-channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's',
        channelAccessToken: 't',
        displayName: 'Test Brand',
      }),
    });
    const { id } = (await res.json()) as { id: string };
    return id;
  }

  function patch(id: string, body: unknown) {
    return buildApp().request(`/api/v1/line-channels/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function storedChannel() {
    return db
      .select({
        channelId: lineChannels.channelId,
        channelSecret: lineChannels.channelSecret,
        channelAccessToken: lineChannels.channelAccessToken,
      })
      .from(lineChannels)
      .where(eq(lineChannels.channelId, TEST_CHANNEL_ID));
  }

  it.each([
    [{ channelSecret: 's2' }, 's2', 't'], // pragma: allowlist secret
    [{ channelAccessToken: 't2' }, 's', 't2'],
    [{ channelSecret: 's2', channelAccessToken: 't2' }, 's2', 't2'], // pragma: allowlist secret
  ])(
    'PATCH %o は指定した認証情報だけを差し替え、応答に含めない',
    async (input, channelSecret, channelAccessToken) => {
      const id = await createChannel();

      // channelId は指定されても変更しない
      const res = await patch(id, { ...input, channelId: 'changed' });

      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.id).toBe(id);
      expect(body).not.toHaveProperty('channelSecret');
      expect(body).not.toHaveProperty('channelAccessToken');
      expect(await storedChannel()).toEqual([
        { channelId: TEST_CHANNEL_ID, channelSecret, channelAccessToken },
      ]);
    },
  );

  function post(body: unknown) {
    return buildApp().request('/api/v1/line-channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  const validBody = {
    channelId: TEST_CHANNEL_ID,
    channelSecret: 's',
    channelAccessToken: 't',
    displayName: 'Test Brand',
  };

  it('POST は認証情報の前後の空白を取り除いて保存する', async () => {
    const res = await post({
      ...validBody,
      channelId: ` ${TEST_CHANNEL_ID} `,
      channelSecret: '  s  ', // pragma: allowlist secret
      channelAccessToken: '\u3000t\n',
    });

    expect(res.status).toBe(201);
    expect(await storedChannel()).toEqual([
      {
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's',
        channelAccessToken: 't',
      },
    ]);
  });

  it.each(['channelId', 'channelSecret', 'channelAccessToken'])(
    'POST は %s が空白だけなら 400 を返し、登録しない',
    async (field) => {
      const res = await post({ ...validBody, [field]: '   ' });

      expect(res.status).toBe(400);
      const rows = await db
        .select({ id: lineChannels.id })
        .from(lineChannels)
        .where(eq(lineChannels.tenantId, tenantId));
      expect(rows).toEqual([]);
    },
  );

  it('PATCH は認証情報の前後の空白を取り除いて保存する', async () => {
    const id = await createChannel();

    const res = await patch(id, {
      channelSecret: ' s2 ', // pragma: allowlist secret
      channelAccessToken: '\tt2\n',
    });

    expect(res.status).toBe(200);
    expect(await storedChannel()).toEqual([
      {
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's2', // pragma: allowlist secret
        channelAccessToken: 't2',
      },
    ]);
  });

  it.each([
    {},
    { channelSecret: '' },
    { channelAccessToken: '' },
    { channelSecret: '   ' }, // pragma: allowlist secret
    { channelAccessToken: '   ' },
  ])('PATCH %o は 400 を返し、何も変更しない', async (input) => {
    const id = await createChannel();

    const res = await patch(id, input);

    expect(res.status).toBe(400);
    expect(await storedChannel()).toEqual([
      {
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's',
        channelAccessToken: 't',
      },
    ]);
  });

  it.each(['not-a-uuid', '11111111-1111-4111-8111-111111111111'])(
    'PATCH は存在しない ID %s に 404 を返す',
    async (id) => {
      const res = await patch(id, { channelSecret: 's2' }); // pragma: allowlist secret
      expect(res.status).toBe(404);
    },
  );

  it('DELETE removes a channel by id', async () => {
    const app = buildApp();
    const created = await app.request('/api/v1/line-channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: TEST_CHANNEL_ID,
        channelSecret: 's',
        channelAccessToken: 't',
        displayName: 'Test Brand',
      }),
    });
    const { id } = (await created.json()) as { id: string };
    const del = await app.request(`/api/v1/line-channels/${id}`, {
      method: 'DELETE',
    });
    expect(del.status).toBe(204);

    const remaining = await db
      .select()
      .from(lineChannels)
      .where(eq(lineChannels.channelId, TEST_CHANNEL_ID));
    expect(remaining).toHaveLength(0);
  });
});
