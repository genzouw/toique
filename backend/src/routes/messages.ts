import { Hono } from 'hono';
import { and, desc, eq, count, sql, type SQL } from 'drizzle-orm';
import db from '../db.js';
import {
  inboundMessages,
  lineChannels,
  lineUnsentMessages,
  lineMessageIdExpr,
} from '../schema.js';

// メソッドチェーンで定義する。frontend と共有する型（src/rpc-types.ts）を導くため。
const app = new Hono()
  // ⚡ Bolt: Provide a count endpoint to avoid over-fetching message data just for dashboard aggregates.
  .get('/count', async (c) => {
    const tenant = c.get('tenant');
    const [row] = await db
      .select({ count: count() })
      .from(inboundMessages)
      .innerJoin(
        lineChannels,
        eq(lineChannels.id, inboundMessages.lineChannelId),
      )
      .where(eq(lineChannels.tenantId, tenant.id));
    return c.json({ count: row?.count ?? 0 });
  })

  .get('/', async (c) => {
    const tenant = c.get('tenant');
    // ⚡ Bolt: Exclude the large JSON 'rawEvent' column from list endpoints to reduce db I/O and payload size.
    const rows = await db
      .select({
        id: inboundMessages.id,
        lineChannelId: inboundMessages.lineChannelId,
        lineUserId: inboundMessages.lineUserId,
        eventType: inboundMessages.eventType,
        messageType: inboundMessages.messageType,
        // 本文の消去が失敗して行に残っていても、取り消しの記録があれば返さない
        text: sql<
          string | null
        >`case when ${lineUnsentMessages.messageId} is null then ${inboundMessages.text} end`,
        receivedAt: inboundMessages.receivedAt,
        // mapWith の型は null を含まないため、型だけを補う
        unsentAt:
          sql`coalesce(${inboundMessages.unsentAt}, ${lineUnsentMessages.unsentAt})`.mapWith(
            inboundMessages.unsentAt,
          ) as SQL<Date | null>,
      })
      .from(inboundMessages)
      .innerJoin(
        lineChannels,
        eq(lineChannels.id, inboundMessages.lineChannelId),
      )
      .leftJoin(
        lineUnsentMessages,
        and(
          eq(lineUnsentMessages.lineChannelId, inboundMessages.lineChannelId),
          eq(
            lineUnsentMessages.messageId,
            lineMessageIdExpr(inboundMessages.rawEvent),
          ),
          eq(inboundMessages.eventType, 'message'),
        ),
      )
      .where(eq(lineChannels.tenantId, tenant.id))
      .orderBy(desc(inboundMessages.receivedAt))
      .limit(100);
    return c.json(rows);
  });

export default app;
export type MessagesRoute = typeof app;
