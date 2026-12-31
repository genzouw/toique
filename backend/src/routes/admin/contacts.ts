import { z } from 'zod';
import { Hono } from 'hono';
import { desc, eq } from 'drizzle-orm';
import db from '../../db.js';
import { CONTACT_STATUSES, contacts, tenants } from '../../schema.js';
import { idParam } from '../../lib/validation.js';

const statusBody = z.enum(CONTACT_STATUSES);

// 画面は PATCH /:id のレスポンスで GET /:id の表示を置き換えるため、両方がこの結果を返す。
function selectContact(executor: Pick<typeof db, 'select'>, id: string) {
  return executor
    .select({
      id: contacts.id,
      userId: contacts.userId,
      tenantId: contacts.tenantId,
      tenantName: tenants.name,
      name: contacts.name,
      email: contacts.email,
      category: contacts.category,
      subject: contacts.subject,
      body: contacts.body,
      url: contacts.url,
      status: contacts.status,
      userAgent: contacts.userAgent,
      ipAddress: contacts.ipAddress,
      createdAt: contacts.createdAt,
      updatedAt: contacts.updatedAt,
    })
    .from(contacts)
    .leftJoin(tenants, eq(tenants.id, contacts.tenantId))
    .where(eq(contacts.id, id))
    .limit(1);
}

// メソッドチェーンで定義する。frontend と共有する型（src/rpc-types.ts）を導くため。
const app = new Hono()
  /**
   * GET /api/v1/admin/contacts
   * 問い合わせ一覧 (新しい順に最大 200 件)
   */
  .get('/', async (c) => {
    const rows = await db
      .select({
        id: contacts.id,
        userId: contacts.userId,
        tenantId: contacts.tenantId,
        tenantName: tenants.name,
        name: contacts.name,
        email: contacts.email,
        category: contacts.category,
        subject: contacts.subject,
        status: contacts.status,
        createdAt: contacts.createdAt,
      })
      .from(contacts)
      .leftJoin(tenants, eq(tenants.id, contacts.tenantId))
      .orderBy(desc(contacts.createdAt))
      .limit(200);
    return c.json(rows);
  })

  /**
   * GET /api/v1/admin/contacts/:id
   */
  .get('/:id', idParam, async (c) => {
    const id = c.req.param('id');
    const [row] = await selectContact(db, id);
    if (!row) return c.text('Not Found', 404);
    return c.json(row);
  })

  /**
   * PATCH /api/v1/admin/contacts/:id
   * ステータス変更 (new / in_review / done)
   */
  .patch('/:id', idParam, async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) return c.text('Invalid JSON', 400);

    const parsed = statusBody.safeParse(body.status);
    if (!parsed.success) return c.text('status is invalid', 400);
    const status = parsed.data;

    const [updated] = await db.transaction(async (tx) => {
      await tx
        .update(contacts)
        .set({ status, updatedAt: new Date() })
        .where(eq(contacts.id, id));
      return selectContact(tx, id);
    });
    if (!updated) return c.text('Not Found', 404);
    return c.json(updated);
  });

export default app;
export type AdminContactsRoute = typeof app;
