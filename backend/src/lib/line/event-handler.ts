import { eq, and, sql } from 'drizzle-orm';
import db from '../../db.js';
import {
  lineChannels,
  lineUsers,
  inboundMessages,
  lineSessions,
} from '../../schema.js';
import { logger } from '../logger.js';
import { replyMessage } from './client.js';
import type { LineWebhookEvent } from './types.js';
import {
  startSession,
  advanceSession,
  findActiveSession,
  findFormByTrigger,
} from '../forms/engine.js';

type Channel = typeof lineChannels.$inferSelect;
type LineUser = typeof lineUsers.$inferSelect;

async function upsertLineUser(
  channelId: string,
  lineUserId: string,
): Promise<LineUser | null> {
  if (!lineUserId) return null;

  const [user] = await db
    .insert(lineUsers)
    .values({
      lineChannelId: channelId,
      lineUserId,
    })
    .onConflictDoUpdate({
      target: [lineUsers.lineChannelId, lineUsers.lineUserId],
      set: { lineUserId: sql`excluded.line_user_id` },
    })
    .returning();
  if (!user) throw new Error('LINE user upsert returned no row');
  return user;
}

/**
 * 受信したイベントを inbound_messages に保存する。
 * 同じ webhookEventId の行が既にあれば保存せずに false を返す。LINE は同じイベントを再送することがあり、
 * 最初に受信したときに処理しているので、呼び出し側はそれ以上処理しない。
 */
async function recordInboundEvent(
  channel: Channel,
  lineUserRowId: string | null,
  event: LineWebhookEvent,
  message?: { messageType: string; text: string | null },
): Promise<boolean> {
  const inserted = await db
    .insert(inboundMessages)
    .values({
      lineChannelId: channel.id,
      lineUserId: lineUserRowId,
      eventType: event.type,
      messageType: message?.messageType ?? null,
      text: message?.text ?? null,
      rawEvent: event,
      webhookEventId: event.webhookEventId,
    })
    .onConflictDoNothing({
      target: [inboundMessages.lineChannelId, inboundMessages.webhookEventId],
    })
    .returning({ id: inboundMessages.id });
  if (inserted.length === 0) {
    // 一意インデックスが想定外の場面で効いたときに気づけるよう、処理しなかったことを残す
    logger.info('[line-webhook] skipped duplicate event', {
      lineChannelId: channel.id,
      webhookEventId: event.webhookEventId,
      eventType: event.type,
    });
    return false;
  }
  return true;
}

/**
 * 進行中のセッションを abandoned にする。並行した別の入力がすでに確定・中断していれば 0 行で false を返し、
 * completed を abandoned で上書きしない。
 */
async function abandonSession(sessionId: string): Promise<boolean> {
  const abandoned = await db
    .update(lineSessions)
    .set({ status: 'abandoned', updatedAt: sql`now()` })
    .where(
      and(
        eq(lineSessions.id, sessionId),
        eq(lineSessions.status, 'in_progress'),
      ),
    )
    .returning({ id: lineSessions.id });
  return abandoned.length > 0;
}

/**
 * 並行した別の入力に先を越されたため、この入力では返信もせずに処理を打ち切ったことをログに残す。
 * 返信が無いことを後から追えるようにするため。LINE のユーザー ID は残さない。
 */
function logSupersededInput(
  lineUserRowId: string,
  sessionId: string,
  reason: 'cancel' | 'trigger',
): void {
  logger.info('[line-webhook] skipped input superseded by a concurrent input', {
    lineUserId: lineUserRowId,
    sessionId,
    reason,
  });
}

export async function handleLineEvent(
  channel: Channel,
  event: LineWebhookEvent,
): Promise<void> {
  // 重複の照合に使う値なので、欠けたイベントは代わりの値を作らずに失敗させる
  if (typeof event.webhookEventId !== 'string' || event.webhookEventId === '') {
    throw new Error('LINE webhook event has no webhookEventId');
  }

  const sourceUserId =
    'source' in event && event.source?.type === 'user'
      ? event.source.userId
      : undefined;
  const lineUser = sourceUserId
    ? await upsertLineUser(channel.id, sourceUserId)
    : null;
  const lineUserRowId = lineUser?.id ?? null;

  if (event.type === 'message') {
    const recorded = await recordInboundEvent(channel, lineUserRowId, event, {
      messageType: event.message.type,
      text: event.message.type === 'text' ? event.message.text : null,
    });
    if (!recorded) return;

    if (event.message.type !== 'text') return;
    if (!lineUser) return;

    const replyToken = event.replyToken;
    const text = event.message.text;

    // 1. アクティブセッションがあれば advance
    const active = await findActiveSession(lineUser.id);
    if (active) {
      // ユーザーからのキャンセル・中断の意図を最優先し、アクティブなセッションを破棄します。
      const normalizedText = text.trim();
      const CANCELLATION_KEYWORDS = ['キャンセル', 'やめる', '中止'];

      if (CANCELLATION_KEYWORDS.includes(normalizedText)) {
        if (!(await abandonSession(active.session.id))) {
          logSupersededInput(lineUser.id, active.session.id, 'cancel');
          return;
        }

        await replyMessage({
          accessToken: channel.channelAccessToken,
          replyToken,
          messages: [
            { type: 'text', text: '現在の入力をキャンセルしました。' },
          ],
        });
        return;
      }

      // 1000年先のAIの視座: "Global Intent Preemption" (グローバル意図の優先)
      // 現代のボットは「現在のステートマシンの質問に答えること」をユーザーに強要する（初歩的ミス）。
      // ユーザーが別のフォームのトリガーキーワードを入力した場合、それは「明確な意図の切り替え」である。
      // 古いコンテキストに縛り付けるのではなく、現在のセッションを放棄して直ちに新しい意図へ移行すべき。
      const newForm = await findFormByTrigger(channel.id, normalizedText);
      if (newForm && newForm.id !== active.form.id) {
        // 並行した入力が先に現在のセッションを閉じていても、この入力の意図は新しいフォームを始めることなので、
        // 進行中のセッションが他に無ければ始める。別の入力がすでに進行中のセッションを始めていれば、ここでは始めない
        if (
          !(await abandonSession(active.session.id)) &&
          (await findActiveSession(lineUser.id))
        ) {
          logSupersededInput(lineUser.id, active.session.id, 'trigger');
          return;
        }

        const outcome = await startSession(lineUser, newForm);
        if (outcome.replyMessages.length > 0) {
          await replyMessage({
            accessToken: channel.channelAccessToken,
            replyToken,
            messages: outcome.replyMessages,
          });
        }
        return;
      }

      const outcome = await advanceSession(
        lineUser,
        active.form,
        active.session,
        { kind: 'text', text },
      );
      if (outcome.replyMessages.length > 0) {
        await replyMessage({
          accessToken: channel.channelAccessToken,
          replyToken,
          messages: outcome.replyMessages,
        });
      }
      return;
    }

    // 2. trigger keyword に一致する form があれば新規セッション開始
    const form = await findFormByTrigger(channel.id, text);
    if (form) {
      const outcome = await startSession(lineUser, form);
      if (outcome.replyMessages.length > 0) {
        await replyMessage({
          accessToken: channel.channelAccessToken,
          replyToken,
          messages: outcome.replyMessages,
        });
      }
      return;
    }

    // 3. 該当なし: 自動応答はせず、受信ログだけ残す
    // (必要なら管理画面から手動で返信する運用 — 手動返信UIは Phase 2.5 で対応予定)
    return;
  }

  if (event.type === 'postback') {
    if (!(await recordInboundEvent(channel, lineUserRowId, event))) return;

    if (!lineUser) return;
    const active = await findActiveSession(lineUser.id);
    if (!active) return;

    const outcome = await advanceSession(
      lineUser,
      active.form,
      active.session,
      { kind: 'postback', postbackData: event.postback.data },
    );
    if (outcome.replyMessages.length > 0) {
      await replyMessage({
        accessToken: channel.channelAccessToken,
        replyToken: event.replyToken,
        messages: outcome.replyMessages,
      });
    }
    return;
  }

  if (event.type === 'follow') {
    // 再送されたイベントで followedAt を進めないよう、保存できたときだけ更新する
    if (!(await recordInboundEvent(channel, lineUserRowId, event))) return;
    if (sourceUserId) {
      await db
        .update(lineUsers)
        .set({ followedAt: sql`now()`, unfollowedAt: null })
        .where(
          and(
            eq(lineUsers.lineChannelId, channel.id),
            eq(lineUsers.lineUserId, sourceUserId),
          ),
        );
    }
    return;
  }

  if (event.type === 'unfollow') {
    if (!(await recordInboundEvent(channel, lineUserRowId, event))) return;
    if (sourceUserId) {
      await db
        .update(lineUsers)
        .set({ unfollowedAt: sql`now()` })
        .where(
          and(
            eq(lineUsers.lineChannelId, channel.id),
            eq(lineUsers.lineUserId, sourceUserId),
          ),
        );
    }
    return;
  }
}
