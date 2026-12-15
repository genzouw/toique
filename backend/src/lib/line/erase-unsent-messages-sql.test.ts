import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import db from '../../db.js';
import {
  lineChannels,
  inboundMessages,
  lineUnsentMessages,
  tenants,
} from '../../schema.js';
import { handleLineEvent } from './event-handler.js';

// backup/backup.sh がダンプの前に実行する SQL を、実 DB に流して確かめる
const ERASE_SQL = readFileSync(
  new URL('../../../../backup/erase-unsent-messages.sql', import.meta.url),
  'utf8',
);

const UNSENT_AT = new Date('2026-01-02T03:04:05.678Z');

type Row = typeof inboundMessages.$inferSelect;

let tenantId: string;
let channel: typeof lineChannels.$inferSelect;
let otherChannel: typeof lineChannels.$inferSelect;

async function insertChannel() {
  const [c] = await db
    .insert(lineChannels)
    .values({
      tenantId,
      channelId: `test-erase-sql-${randomUUID()}`,
      channelSecret: 'sec', // pragma: allowlist secret
      channelAccessToken: 'tok',
      displayName: 'Erase SQL',
      isActive: true,
    })
    .returning();
  return c!;
}

function locationEvent(messageId: string) {
  return {
    type: 'message',
    replyToken: 'rt',
    timestamp: 1,
    message: {
      type: 'location',
      id: messageId,
      address: '東京都千代田区1-1',
      latitude: 35.6,
      longitude: 139.7,
    },
  };
}

// 消去に失敗した状態（本文が残った行）を直接作る
async function insertMessage(
  channelRowId: string,
  messageId: string,
  values: Partial<typeof inboundMessages.$inferInsert> = {},
) {
  const [row] = await db
    .insert(inboundMessages)
    .values({
      lineChannelId: channelRowId,
      eventType: 'message',
      messageType: 'location',
      text: '090-1234-5678',
      rawEvent: locationEvent(messageId),
      ...values,
    })
    .returning();
  return row!;
}

async function recordUnsend(channelRowId: string, messageId: string) {
  await db.insert(lineUnsentMessages).values({
    lineChannelId: channelRowId,
    messageId,
    unsentAt: UNSENT_AT,
  });
}

/**
 * SQL を流した後の行を返す。SQL は全テナントの行が対象なので、
 * 並行して動く他のテストの行を書き換えないよう、トランザクションを巻き戻す。
 */
async function runEraseSql(): Promise<Map<string, Row>> {
  const rollback = new Error('rollback');
  let rows: Row[] = [];
  await db
    .transaction(async (tx) => {
      await tx.execute(sql.raw(ERASE_SQL));
      for (const id of [channel.id, otherChannel.id]) {
        rows = rows.concat(
          await tx
            .select()
            .from(inboundMessages)
            .where(eq(inboundMessages.lineChannelId, id)),
        );
      }
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  return new Map(rows.map((row) => [row.id, row]));
}

describe('backup/erase-unsent-messages.sql', () => {
  beforeEach(async () => {
    const [t] = await db
      .insert(tenants)
      .values({ name: 'Erase SQL Test' })
      .returning({ id: tenants.id });
    tenantId = t!.id;
    channel = await insertChannel();
    otherChannel = await insertChannel();
  });

  afterEach(async () => {
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it('erases a message left behind by a failed erasure, using the recorded unsent_at', async () => {
    const messageId = `m-${randomUUID()}`;
    const target = await insertMessage(channel.id, messageId);
    await recordUnsend(channel.id, messageId);

    const erased = (await runEraseSql()).get(target.id)!;

    expect(erased.text).toBeNull();
    expect(erased.unsentAt).toEqual(UNSENT_AT);
    expect(erased.rawEvent).toEqual({
      ...locationEvent(messageId),
      message: { id: messageId, type: 'location' },
    });
  });

  it('produces the same row as the erasure in the webhook handler', async () => {
    const messageId = `m-${randomUUID()}`;
    const bySql = await insertMessage(channel.id, messageId);
    await recordUnsend(channel.id, messageId);
    const byHandler = await insertMessage(otherChannel.id, messageId);
    await handleLineEvent(otherChannel, {
      type: 'unsend',
      webhookEventId: `wh-${randomUUID()}`,
      source: { type: 'user', userId: `U-${randomUUID()}` },
      timestamp: UNSENT_AT.getTime(),
      unsend: { messageId },
    });

    const rows = await runEraseSql();

    const erasedParts = ({ text, rawEvent, unsentAt }: Row) => ({
      text,
      rawEvent,
      unsentAt,
    });
    expect(erasedParts(rows.get(bySql.id)!)).toEqual(
      erasedParts(rows.get(byHandler.id)!),
    );
  });

  it('leaves rows that already have unsent_at, have no record, or are not messages', async () => {
    const erasedId = `m-${randomUUID()}`;
    const alreadyErased = await insertMessage(channel.id, erasedId, {
      unsentAt: new Date('2026-01-01T00:00:00Z'),
    });
    await recordUnsend(channel.id, erasedId);

    // 取り消しの記録は別のチャネルにだけある
    const otherId = `m-${randomUUID()}`;
    const inOtherChannel = await insertMessage(otherChannel.id, otherId);
    await recordUnsend(channel.id, otherId);

    const postbackId = `m-${randomUUID()}`;
    const notMessage = await insertMessage(channel.id, postbackId, {
      eventType: 'postback',
    });
    await recordUnsend(channel.id, postbackId);

    const rows = await runEraseSql();

    for (const before of [alreadyErased, inOtherChannel, notMessage]) {
      expect(rows.get(before.id)).toEqual(before);
    }
  });
});
