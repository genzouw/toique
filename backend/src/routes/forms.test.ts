import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import db from '../db.js';
import { forms, lineChannels, tenants } from '../schema.js';

vi.mock('../middleware/auth.js', () => ({
  requireAuth: async (_c: unknown, next: () => Promise<void>) => {
    await next();
  },
}));
vi.mock('../auth/better-auth.js', () => ({
  auth: { api: { getSession: async () => null } },
}));

const { default: formsRoute } = await import('./forms.js');

// 質問文が空なので、保存時の検証を通らない
const invalidSchema = {
  startStep: 'note',
  steps: {
    note: { type: 'text', prompt: '', field: 'note', next: 'complete' },
    complete: { type: 'end', thanks: 'ありがとう' },
  },
};

let tenantId: string;
let formId: string;

function patch(body: unknown, asTenantId = tenantId) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('tenant', {
      id: asTenantId,
      name: 'Forms Test',
      plan: 'free',
      role: 'admin',
      unlimited: true,
    });
    await next();
  });
  app.route('/forms', formsRoute);
  return app.request(`/forms/${formId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function setStatus(status: 'draft' | 'published' | 'archived') {
  await db.update(forms).set({ status }).where(eq(forms.id, formId));
}

async function storedForm() {
  const [row] = await db
    .select({
      name: forms.name,
      status: forms.status,
      schema: forms.schema,
      version: forms.version,
    })
    .from(forms)
    .where(eq(forms.id, formId));
  return row!;
}

describe('検証を通らないスキーマが保存済みのフォームの PATCH', () => {
  beforeEach(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({ name: 'Forms Test' })
      .returning({ id: tenants.id });
    tenantId = tenant!.id;

    const [channel] = await db
      .insert(lineChannels)
      .values({
        tenantId,
        channelId: `forms-test-${randomUUID()}`,
        channelSecret: 's',
        channelAccessToken: 't',
        displayName: 'Forms Test',
      })
      .returning({ id: lineChannels.id });

    const [form] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channel!.id,
        name: 'f',
        status: 'published',
        schema: invalidSchema,
      })
      .returning({ id: forms.id });
    formId = form!.id;
  });

  afterEach(async () => {
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it('同じ内容のスキーマを添えた状態の変更は受け付ける', async () => {
    const res = await patch({ status: 'archived', schema: invalidSchema });
    expect(res.status).toBe(200);
    expect(await storedForm()).toMatchObject({
      name: 'f',
      status: 'archived',
      schema: invalidSchema,
    });
  });

  it('検証を通らない内容への変更は 400 で弾き、状態も変えない', async () => {
    const res = await patch({
      status: 'archived',
      schema: {
        ...invalidSchema,
        steps: {
          ...invalidSchema.steps,
          complete: { type: 'end', thanks: '' },
        },
      },
    });
    expect(res.status).toBe(400);
    expect(await storedForm()).toMatchObject({
      name: 'f',
      status: 'published',
      schema: invalidSchema,
    });
  });

  it('他のテナントのフォームと同じ内容でも 400 で弾く', async () => {
    const res = await patch(
      { status: 'archived', schema: invalidSchema },
      randomUUID(),
    );
    expect(res.status).toBe(400);
    expect((await storedForm()).status).toBe('published');
  });

  it.each(['draft', 'archived'] as const)(
    '%s から公開への変更は、同じ内容のスキーマを添えても 400 で弾く',
    async (status) => {
      await setStatus(status);
      const res = await patch({ status: 'published', schema: invalidSchema });
      expect(res.status).toBe(400);
      expect((await storedForm()).status).toBe(status);
    },
  );

  it('スキーマを添えなくても、公開への変更は 400 で弾く', async () => {
    await setStatus('draft');
    const res = await patch({ status: 'published' });
    expect(res.status).toBe(400);
    expect((await storedForm()).status).toBe('draft');
  });

  it('保存内容が検証を通る下書きは、スキーマを添えずに公開できる', async () => {
    const validSchema = {
      ...invalidSchema,
      steps: {
        ...invalidSchema.steps,
        note: { ...invalidSchema.steps.note, prompt: '内容を入力してください' },
      },
    };
    await db
      .update(forms)
      .set({ status: 'draft', schema: validSchema })
      .where(eq(forms.id, formId));
    const res = await patch({ status: 'published' });
    expect(res.status).toBe(200);
    expect(await storedForm()).toMatchObject({
      name: 'f',
      status: 'published',
      schema: validSchema,
    });
  });

  it('公開中のフォームは、同じ内容のスキーマと公開中の指定を添えて更新できる', async () => {
    const res = await patch({
      name: 'renamed',
      status: 'published',
      schema: invalidSchema,
    });
    expect(res.status).toBe(200);
    expect(await storedForm()).toMatchObject({
      name: 'renamed',
      status: 'published',
      schema: invalidSchema,
    });
  });

  it('版を添えても、不正な内容が保存済みの下書きを直しながら公開できる', async () => {
    await setStatus('draft');
    const fixed = {
      ...invalidSchema,
      steps: {
        ...invalidSchema.steps,
        note: { type: 'text', prompt: '質問', field: 'note', next: 'complete' },
      },
    };
    const res = await patch({
      status: 'published',
      schema: fixed,
      version: 1,
    });
    expect(res.status).toBe(200);
    expect(await storedForm()).toMatchObject({
      status: 'published',
      schema: fixed,
      version: 2,
    });
  });

  it('古い版を添えた保存は 409 で弾き、先に保存した内容を残す', async () => {
    const newer = {
      ...invalidSchema,
      steps: {
        ...invalidSchema.steps,
        note: {
          type: 'text',
          prompt: '直した質問',
          field: 'note',
          next: 'complete',
        },
      },
    };
    const first = await patch({ schema: newer, version: 1 });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ version: 2 });

    const stale = await patch({
      status: 'archived',
      schema: invalidSchema,
      version: 1,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: expect.stringContaining('別の画面で更新されています'),
    });
    expect(await storedForm()).toMatchObject({
      status: 'published',
      schema: newer,
      version: 2,
    });
  });

  it('並行する保存の確定を待ってから版を比べる', async () => {
    let pending!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.update(forms).set({ version: 2 }).where(eq(forms.id, formId));
      const [holder] = await tx.execute(sql`select pg_backend_pid() as pid`);
      pending = Promise.resolve(patch({ name: 'g', version: 1 }));
      // PATCH がこのトランザクションのロックを待ち始めてからコミットする。
      // pg_stat_activity はトランザクション内では内容が固定されるため、tx の外から見る
      await vi.waitFor(async () => {
        const waiting = await db.execute(
          sql`select 1 from pg_stat_activity
              where ${holder!.pid}::int = any(pg_blocking_pids(pid))`,
        );
        expect(waiting).toHaveLength(1);
      });
    });

    expect((await pending).status).toBe(409);
    expect(await storedForm()).toMatchObject({ name: 'f', version: 2 });
  });

  it('他のテナントからの版を添えた保存は、版が違っても 404 にする', async () => {
    const res = await patch({ name: 'g', version: 9 }, randomUUID());
    expect(res.status).toBe(404);
    expect(await storedForm()).toMatchObject({ name: 'f', version: 1 });
  });

  it('版を省いた保存は比較せずに受け付け、版を増やす', async () => {
    expect((await patch({ name: 'g' })).status).toBe(200);
    expect((await patch({ name: 'h' })).status).toBe(200);
    expect(await storedForm()).toMatchObject({ name: 'h', version: 3 });
  });
});
