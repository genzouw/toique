import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { inspectRoutes } from 'hono/dev';
import {
  forms,
  inboundMessages,
  lineChannels,
  lineUsers,
  submissions,
  tenantMembers,
  tenants,
  users,
} from './schema.js';

// 未認証の拒否とテナント分離を、登録済みの全ルートについて固定する。
// ルートを足したら、下のどれかの一覧に加えるまでこのテストは失敗する。
const session = vi.hoisted(() => ({
  user: null as null | { id: string; email: string; name: string },
}));

vi.mock('@hono/node-server', () => ({ serve: vi.fn() }));
vi.mock('./lib/stripe.js', () => ({ stripe: {}, STRIPE_PRO_PRICE_ID: '' }));
vi.mock('./auth/better-auth.js', () => ({
  auth: {
    api: {
      getSession: async () => (session.user ? { user: session.user } : null),
    },
    handler: async () => new Response(null, { status: 404 }),
  },
}));

const { default: app } = await import('./index.js');
const { default: db } = await import('./db.js');

// 認証なしで呼べるルート
const PUBLIC = [
  'GET /health',
  'GET /api/auth/*',
  'POST /api/auth/*',
  'POST /webhooks/line/:channelId',
  'POST /webhooks/stripe',
  'POST /api/v1/contact',
  'POST /api/v1/verify-email',
];
// 未認証の拒否だけを確かめるルート（テナントの分離は検査しない）
const AUTH_ONLY = [
  'POST /api/v1/onboarding',
  'POST /api/v1/billing/checkout',
  'POST /api/v1/billing/portal',
];
// 運営者の Basic 認証が要るルート（テナントのユーザーとしてログインしていても拒否する）
const OPERATOR = [
  'GET /api/v1/admin/me',
  'GET /api/v1/admin/contacts',
  'GET /api/v1/admin/contacts/:id',
  'PATCH /api/v1/admin/contacts/:id',
  'GET /api/v1/admin/users',
  'GET /api/v1/admin/users/:id',
];

type Seed = {
  tenantId: string;
  userId: string;
  channelId: string;
  formId: string;
};
let a: Seed;
let b: Seed;

async function seed(): Promise<Seed> {
  const id = randomUUID();
  const [user] = await db
    .insert(users)
    .values({ name: 'T', email: `isolation-${id}@example.com` })
    .returning({ id: users.id });
  const [tenant] = await db
    .insert(tenants)
    .values({ name: `isolation-${id}`, plan: 'pro' })
    .returning({ id: tenants.id });
  const tenantId = tenant!.id;
  await db.insert(tenantMembers).values({ tenantId, userId: user!.id });
  const [channel] = await db
    .insert(lineChannels)
    .values({
      tenantId,
      channelId: `isolation-${id}`,
      channelSecret: 's',
      channelAccessToken: 't',
      displayName: 'T',
    })
    .returning({ id: lineChannels.id });
  const [form] = await db
    .insert(forms)
    .values({
      tenantId,
      lineChannelId: channel!.id,
      name: 'T',
      schema: formSchema,
    })
    .returning({ id: forms.id });
  const [lineUser] = await db
    .insert(lineUsers)
    .values({ lineChannelId: channel!.id, lineUserId: `U-${id}` })
    .returning({ id: lineUsers.id });
  await db.insert(submissions).values({
    tenantId,
    formId: form!.id,
    lineUserId: lineUser!.id,
    answers: { note: `secret-${tenantId}` },
  });
  await db.insert(inboundMessages).values({
    lineChannelId: channel!.id,
    eventType: 'message',
    rawEvent: {},
  });
  return {
    tenantId,
    userId: user!.id,
    channelId: channel!.id,
    formId: form!.id,
  };
}

const formSchema = {
  startStep: 'note',
  steps: {
    note: { type: 'text', prompt: 'p', field: 'note', next: 'end' },
    end: { type: 'end', thanks: 't' },
  },
};

function send(method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      // 運営者認証の失敗回数制限（IP ごとに 5 回）に掛からないよう、毎回変える
      'x-forwarded-for': randomUUID(),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// テナントのデータを扱うルート。A としてログインし、B のデータに届かないことを確かめる。
const TENANT_CASES: Record<string, () => Promise<void>> = {
  'GET /api/v1/onboarding/me': async () => {
    // 絞り込みが無いと先頭の 1 行が返るため、両方のテナントで確かめる
    for (const s of [a, b]) {
      loginAs(s);
      const res = await send('GET', '/api/v1/onboarding/me');
      expect(await res.json()).toMatchObject({ tenant: { id: s.tenantId } });
    }
  },
  'GET /api/v1/line-channels': () => listExcludesB('/api/v1/line-channels'),
  'GET /api/v1/forms': () => listExcludesB('/api/v1/forms'),
  'GET /api/v1/submissions': () => listExcludesB('/api/v1/submissions'),
  'GET /api/v1/messages': async () => {
    const res = await send('GET', '/api/v1/messages');
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { lineChannelId: string }[];
    expect(rows.map((r) => r.lineChannelId)).toEqual([a.channelId]);
  },
  'GET /api/v1/messages/count': async () => {
    const res = await send('GET', '/api/v1/messages/count');
    expect(await res.json()).toEqual({ count: 1 });
  },
  'GET /api/v1/usage': async () => {
    const res = await send('GET', '/api/v1/usage');
    expect(res.status).toBe(200);
    const { usage } = (await res.json()) as {
      usage: Record<string, { current: number }>;
    };
    expect(Object.values(usage).map((u) => u.current)).toEqual([1, 1, 1]);
  },
  'GET /api/v1/submissions/export': async () => {
    const other = await send(
      'GET',
      `/api/v1/submissions/export?formId=${b.formId}`,
    );
    expect(other.status).toBe(404);
    // A のフォームに B の回答が紐付いていても、CSV に出さない
    const [bUser] = await db
      .select({ id: lineUsers.id })
      .from(lineUsers)
      .where(eq(lineUsers.lineChannelId, b.channelId));
    await db.insert(submissions).values({
      tenantId: b.tenantId,
      formId: a.formId,
      lineUserId: bUser!.id,
      answers: { note: `secret-${b.tenantId}` },
    });
    const own = await send(
      'GET',
      `/api/v1/submissions/export?formId=${a.formId}`,
    );
    const csv = await own.text();
    expect(csv).toContain(a.tenantId);
    expect(csv).not.toContain(b.tenantId);
  },
  'GET /api/v1/forms/:id': async () => {
    expect((await send('GET', `/api/v1/forms/${a.formId}`)).status).toBe(200);
    expect((await send('GET', `/api/v1/forms/${b.formId}`)).status).toBe(404);
  },
  'POST /api/v1/forms': async () => {
    const res = await send('POST', '/api/v1/forms', {
      name: 'x',
      lineChannelId: b.channelId,
      schema: formSchema,
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('lineChannelId not in this tenant');
  },
  'PATCH /api/v1/forms/:id': async () => {
    const res = await send('PATCH', `/api/v1/forms/${b.formId}`, { name: 'x' });
    expect(res.status).toBe(404);
    const [row] = await db
      .select({ name: forms.name })
      .from(forms)
      .where(eq(forms.id, b.formId));
    expect(row).toEqual({ name: 'T' });
  },
  'DELETE /api/v1/forms/:id': async () => {
    const res = await send('DELETE', `/api/v1/forms/${b.formId}`);
    expect(res.status).toBe(204);
    const rows = await db
      .select({ id: forms.id })
      .from(forms)
      .where(eq(forms.id, b.formId));
    expect(rows).toHaveLength(1);
  },
  'PATCH /api/v1/line-channels/:id': async () => {
    const res = await send('PATCH', `/api/v1/line-channels/${b.channelId}`, {
      channelAccessToken: 'x',
    });
    expect(res.status).toBe(404);
    const [row] = await db
      .select({ token: lineChannels.channelAccessToken })
      .from(lineChannels)
      .where(eq(lineChannels.id, b.channelId));
    expect(row).toEqual({ token: 't' });
  },
  'DELETE /api/v1/line-channels/:id': async () => {
    const res = await send('DELETE', `/api/v1/line-channels/${b.channelId}`);
    expect(res.status).toBe(204);
    const rows = await db
      .select({ id: lineChannels.id })
      .from(lineChannels)
      .where(eq(lineChannels.id, b.channelId));
    expect(rows).toHaveLength(1);
  },
  'POST /api/v1/line-channels': async () => {
    const res = await send('POST', '/api/v1/line-channels', {
      channelId: `isolation-${randomUUID()}`,
      channelSecret: 's',
      channelAccessToken: 't',
      displayName: 'x',
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; tenantId: string };
    expect(created.tenantId).toBe(a.tenantId);
    // 件数を見るほかのケースに影響しないよう消す
    await db.delete(lineChannels).where(eq(lineChannels.id, created.id));
  },
};

function loginAs(s: Seed) {
  session.user = { id: s.userId, email: 'a@example.com', name: 'T' };
}

async function listExcludesB(path: string) {
  const res = await send('GET', path);
  expect(res.status).toBe(200);
  const rows = (await res.json()) as { tenantId: string }[];
  expect(rows.map((r) => r.tenantId)).toEqual([a.tenantId]);
}

const registered = [
  ...new Set(
    inspectRoutes(app)
      .filter((r) => r.method !== 'ALL' || !r.isMiddleware)
      .map((r) => `${r.method} ${r.path}`),
  ),
].sort();
const PROTECTED = [...AUTH_ONLY, ...OPERATOR, ...Object.keys(TENANT_CASES)];

describe('全ルートの認証とテナント分離', () => {
  beforeAll(async () => {
    a = await seed();
    b = await seed();
  });
  afterAll(async () => {
    await db
      .delete(tenants)
      .where(inArray(tenants.id, [a.tenantId, b.tenantId]));
    await db.delete(users).where(inArray(users.id, [a.userId, b.userId]));
  });

  it('登録済みの全ルートが、公開・認証のみ・運営者・テナントのどれかに分類されている', () => {
    expect(registered).toEqual([...PUBLIC, ...PROTECTED].sort());
  });

  it.each(OPERATOR)(
    '%s はテナントのユーザーを 401 で拒否する',
    async (route) => {
      loginAs(a);
      const [method, path] = route.split(' ') as [string, string];
      const res = await send(
        method,
        path.replace(':id', randomUUID()),
        method === 'GET' ? undefined : {},
      );
      expect(res.status).toBe(401);
    },
  );

  // どちらでログインしても同じ行を返す絞り込みの誤りは、片方のテナントで失敗する
  it('requireTenant はログインしたユーザーのテナントを選ぶ', async () => {
    for (const s of [a, b]) {
      loginAs(s);
      const res = await send('GET', '/api/v1/line-channels');
      expect(res.status).toBe(200);
      const rows = (await res.json()) as { tenantId: string }[];
      expect(rows.map((r) => r.tenantId)).toEqual([s.tenantId]);
    }
  });

  it.each(PROTECTED)('%s は未認証を 401 で拒否する', async (route) => {
    session.user = null;
    const [method, path] = route.split(' ') as [string, string];
    const res = await send(
      method,
      path.replace(':id', randomUUID()),
      method === 'GET' ? undefined : {},
    );
    expect(res.status).toBe(401);
  });

  it.each(Object.entries(TENANT_CASES))(
    '%s は他テナントのデータに届かない',
    async (_route, run) => {
      expect.hasAssertions();
      loginAs(a);
      await run();
    },
  );
});
