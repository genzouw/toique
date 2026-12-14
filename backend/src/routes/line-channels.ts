import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import db from '../db.js';
import { lineChannels } from '../schema.js';
import { checkQuota } from '../lib/quota.js';
import { jsonBody } from '../lib/validation.js';

// channelSecret・channelAccessToken は長さを LINE 側が決めるため上限を付けない
const lineChannelCreateBody = z.object({
  channelId: z.string().min(1),
  channelSecret: z.string().min(1),
  channelAccessToken: z.string().min(1),
  displayName: z.string().min(1),
});

// 再発行した認証情報の差し替え用。省略した項目は変更しない。
// channelId は Webhook URL の一部なので変更させない。
const lineChannelCredentialsBody = z
  .object({
    channelSecret: z.string().min(1).optional(),
    channelAccessToken: z.string().min(1).optional(),
  })
  .refine(
    (v) => v.channelSecret !== undefined || v.channelAccessToken !== undefined,
    {
      path: ['body'],
      message: 'channelSecret か channelAccessToken のどちらかが必要です',
    },
  );

const app = new Hono();

const safeChannelColumns = {
  id: lineChannels.id,
  tenantId: lineChannels.tenantId,
  channelId: lineChannels.channelId,
  displayName: lineChannels.displayName,
  isActive: lineChannels.isActive,
  createdAt: lineChannels.createdAt,
};

app.get('/', async (c) => {
  const tenant = c.get('tenant');
  const rows = await db
    .select(safeChannelColumns)
    .from(lineChannels)
    .where(eq(lineChannels.tenantId, tenant.id));
  return c.json(rows);
});

app.post('/', jsonBody(lineChannelCreateBody), async (c) => {
  const tenant = c.get('tenant');
  const body = c.req.valid('json');

  const quota = await checkQuota(tenant.id, tenant.plan, 'lineChannels', {
    unlimited: tenant.unlimited,
  });
  if (!quota.allowed) {
    return c.json(
      { error: 'LINEチャネルの登録上限に達しています', ...quota },
      403,
    );
  }

  const [created] = await db
    .insert(lineChannels)
    .values({
      tenantId: tenant.id,
      channelId: body.channelId,
      channelSecret: body.channelSecret,
      channelAccessToken: body.channelAccessToken,
      displayName: body.displayName,
    })
    .returning(safeChannelColumns);
  if (!created) throw new Error('LINE channel insert returned no row');

  return c.json(created, 201);
});

app.patch('/:id', jsonBody(lineChannelCredentialsBody), async (c) => {
  const tenant = c.get('tenant');
  const id = c.req.param('id');
  const body = c.req.valid('json');
  // UUID でない値を DB に渡すと型変換の失敗で 500 になる
  if (!z.uuid().safeParse(id).success) return c.notFound();

  const [updated] = await db
    .update(lineChannels)
    .set({
      channelSecret: body.channelSecret,
      channelAccessToken: body.channelAccessToken,
    })
    .where(and(eq(lineChannels.id, id), eq(lineChannels.tenantId, tenant.id)))
    .returning(safeChannelColumns);
  if (!updated) return c.notFound();

  return c.json(updated);
});

app.delete('/:id', async (c) => {
  const tenant = c.get('tenant');
  const id = c.req.param('id');
  await db
    .delete(lineChannels)
    .where(and(eq(lineChannels.id, id), eq(lineChannels.tenantId, tenant.id)));
  return c.body(null, 204);
});

export default app;
