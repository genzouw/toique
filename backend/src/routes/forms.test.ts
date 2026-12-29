import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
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
    expect(await storedForm()).toEqual({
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
    expect(await storedForm()).toEqual({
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
    expect(await storedForm()).toEqual({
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
    expect(await storedForm()).toEqual({
      name: 'renamed',
      status: 'published',
      schema: invalidSchema,
    });
  });
});
