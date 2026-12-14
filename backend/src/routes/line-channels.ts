import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import db from '../db.js';
import { lineChannels } from '../schema.js';
import { checkQuota } from '../lib/quota.js';
import { idParam, jsonBody } from '../lib/validation.js';

// channelSecret・channelAccessToken は長さを LINE 側が決めるため上限を付けない
const lineChannelCreateBody = z.object({
  channelId: z.string().min(1),
  channelSecret: z.string().min(1),
  channelAccessToken: z.string().min(1),
  displayName: z.string().min(1),
});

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

  // channel_id はテナントをまたいで UNIQUE（schema.ts）。登録済みなら行を作らず、0 行が返る。
  // 対象を channel_id に限るため、それ以外の制約違反は従来どおり例外になる。
  const [created] = await db
    .insert(lineChannels)
    .values({
      tenantId: tenant.id,
      channelId: body.channelId,
      channelSecret: body.channelSecret,
      channelAccessToken: body.channelAccessToken,
      displayName: body.displayName,
    })
    .onConflictDoNothing({ target: lineChannels.channelId })
    .returning(safeChannelColumns);
  if (!created) {
    // 自分のテナントで登録済みか、他のテナントで登録済みかは区別して返さない
    return c.json({ error: 'この LINE チャネルはすでに登録されています' }, 409);
  }

  return c.json(created, 201);
});

app.delete('/:id', idParam, async (c) => {
  const tenant = c.get('tenant');
  const id = c.req.param('id');
  await db
    .delete(lineChannels)
    .where(and(eq(lineChannels.id, id), eq(lineChannels.tenantId, tenant.id)));
  return c.body(null, 204);
});

export default app;
