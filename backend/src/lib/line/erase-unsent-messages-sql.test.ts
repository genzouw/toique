import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import db from '../../db.js';
import {
  forms,
  lineChannels,
  lineSessions,
  lineUsers,
  inboundMessages,
  lineUnsentMessages,
  submissions,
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

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * SQL を流した直後に read で読んだ結果を返す。SQL は全テナントの行が対象なので、
 * 並行して動く他のテストの行を書き換えないよう、トランザクションを巻き戻す。
 */
async function readAfterEraseSql<T>(read: (tx: Tx) => Promise<T>): Promise<T> {
  const rollback = new Error('rollback');
  let result!: T;
  await db
    .transaction(async (tx) => {
      await tx.execute(sql.raw(ERASE_SQL));
      result = await read(tx);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  return result;
}

async function runEraseSql(): Promise<Map<string, Row>> {
  const rows = await readAfterEraseSql((tx) =>
    tx
      .select()
      .from(inboundMessages)
      .where(
        inArray(inboundMessages.lineChannelId, [channel.id, otherChannel.id]),
      ),
  );
  return new Map(rows.map((row) => [row.id, row]));
}

const ANSWERS = { name: '山田', phone: '090-1234-5678', color: 'red' };

// 回答の消去に失敗した状態（取り消された回答が残った行）を、セッションと submissions に作る
async function insertAnswers(
  channelRowId: string,
  answerMessageIds: Record<string, string>,
) {
  const lineUserId = `U-${randomUUID()}`;
  const [user] = await db
    .insert(lineUsers)
    .values({ lineChannelId: channelRowId, lineUserId })
    .returning();
  const [form] = await db
    .insert(forms)
    .values({ tenantId, lineChannelId: channelRowId, name: 'f', schema: {} })
    .returning();
  const common = {
    lineUserId: user!.id,
    formId: form!.id,
    answers: ANSWERS,
    answerMessageIds,
  };
  await db.insert(lineSessions).values({
    ...common,
    currentStep: 'color',
    status: 'completed',
    expiresAt: new Date(),
  });
  await db.insert(submissions).values({ ...common, tenantId });
  return { rowId: user!.id, lineUserId };
}

/** SQL を流した後の、セッションと submissions の回答を返す */
async function answersAfterEraseSql(lineUserRowId: string) {
  return readAfterEraseSql(async (tx) => {
    const rows = [];
    for (const table of [lineSessions, submissions]) {
      rows.push(
        ...(await tx
          .select({
            answers: table.answers,
            answerMessageIds: table.answerMessageIds,
          })
          .from(table)
          .where(eq(table.lineUserId, lineUserRowId))),
      );
    }
    return rows;
  });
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

  it('erases every unsent answer left in line_sessions and submissions', async () => {
    const nameId = `m-${randomUUID()}`;
    const phoneId = `m-${randomUUID()}`;
    const user = await insertAnswers(channel.id, {
      name: nameId,
      phone: phoneId,
    });
    await recordUnsend(channel.id, nameId);
    await recordUnsend(channel.id, phoneId);

    const erased = {
      answers: { name: null, phone: null, color: 'red' },
      answerMessageIds: {},
    };
    expect(await answersAfterEraseSql(user.rowId)).toEqual([erased, erased]);
  });

  it('leaves the same answers as the erasure in the webhook handler', async () => {
    const nameId = `m-${randomUUID()}`;
    const phoneId = `m-${randomUUID()}`;
    const messageIds = { name: nameId, phone: phoneId };
    const bySql = await insertAnswers(channel.id, messageIds);
    await recordUnsend(channel.id, phoneId);
    const byHandler = await insertAnswers(otherChannel.id, messageIds);
    await handleLineEvent(otherChannel, {
      type: 'unsend',
      webhookEventId: `wh-${randomUUID()}`,
      source: { type: 'user', userId: byHandler.lineUserId },
      timestamp: UNSENT_AT.getTime(),
      unsend: { messageId: phoneId },
    });

    const expected = {
      answers: { ...ANSWERS, phone: null },
      answerMessageIds: { name: nameId },
    };
    expect(await answersAfterEraseSql(bySql.rowId)).toEqual([
      expected,
      expected,
    ]);
    expect(await answersAfterEraseSql(byHandler.rowId)).toEqual([
      expected,
      expected,
    ]);
  });

  it('leaves answers whose unsend is recorded only in another channel', async () => {
    const messageId = `m-${randomUUID()}`;
    const user = await insertAnswers(otherChannel.id, { name: messageId });
    await recordUnsend(channel.id, messageId);

    const kept = { answers: ANSWERS, answerMessageIds: { name: messageId } };
    expect(await answersAfterEraseSql(user.rowId)).toEqual([kept, kept]);
  });

  it('keeps an answer given again while the SQL waits for the row', async () => {
    const messageId = `m-${randomUUID()}`;
    const user = await insertAnswers(channel.id, { name: messageId });
    await recordUnsend(channel.id, messageId);
    const reanswered = {
      answers: { name: '佐藤' },
      answerMessageIds: { name: 'm-new' },
    };

    let pending!: ReturnType<typeof answersAfterEraseSql>;
    await db.transaction(async (tx) => {
      await tx
        .update(lineSessions)
        .set(reanswered)
        .where(eq(lineSessions.lineUserId, user.rowId));
      const [holder] = await tx.execute(sql`select pg_backend_pid() as pid`);
      pending = answersAfterEraseSql(user.rowId);
      // SQL がこのトランザクションのロックを待ち始めてからコミットする。
      // pg_stat_activity はトランザクション内では内容が固定されるため、tx の外から見る
      await vi.waitFor(async () => {
        const waiting = await db.execute(
          sql`select 1 from pg_stat_activity
              where ${holder!.pid}::int = any(pg_blocking_pids(pid))`,
        );
        expect(waiting).toHaveLength(1);
      });
    });

    const [session] = await pending;
    expect(session).toEqual(reanswered);
  });
});
