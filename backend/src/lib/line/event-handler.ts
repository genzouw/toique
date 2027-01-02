import { eq, and, sql } from 'drizzle-orm';
import db from '../../db.js';
import {
  lineChannels,
  lineUsers,
  inboundMessages,
  lineSessions,
  lineUnsentMessages,
  lineMessageIdExpr,
  submissions,
} from '../../schema.js';
import { logger } from '../logger.js';
import { replyMessage } from './client.js';
import type { LineMessage } from './client.js';
import type { LineUnsendEvent, LineWebhookEvent } from './types.js';
import {
  startSession,
  advanceSession,
  findActiveSession,
  findFormByTrigger,
} from '../forms/engine.js';

type Channel = typeof lineChannels.$inferSelect;
type LineUser = typeof lineUsers.$inferSelect;
type ActiveSession = NonNullable<Awaited<ReturnType<typeof findActiveSession>>>;
type EventOf<T extends LineWebhookEvent['type']> = Extract<
  LineWebhookEvent,
  { type: T }
>;

const CANCELLATION_KEYWORDS = ['キャンセル', 'やめる', '中止'];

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

async function replyIfAny(
  channel: Channel,
  replyToken: string,
  messages: LineMessage[],
): Promise<void> {
  if (messages.length === 0) return;
  await replyMessage({
    accessToken: channel.channelAccessToken,
    replyToken,
    messages,
  });
}

async function cancelSession(
  channel: Channel,
  lineUser: LineUser,
  active: ActiveSession,
  replyToken: string,
): Promise<void> {
  if (!(await abandonSession(active.session.id))) {
    logSupersededInput(lineUser.id, active.session.id, 'cancel');
    return;
  }

  await replyIfAny(channel, replyToken, [
    { type: 'text', text: '現在の入力をキャンセルしました。' },
  ]);
}

async function switchForm(
  channel: Channel,
  lineUser: LineUser,
  active: ActiveSession,
  newForm: ActiveSession['form'],
  replyToken: string,
): Promise<void> {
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
  await replyIfAny(channel, replyToken, outcome.replyMessages);
}

async function handleActiveSessionText(
  channel: Channel,
  lineUser: LineUser,
  active: ActiveSession,
  { id: messageId, text }: { id: string; text: string },
  replyToken: string,
): Promise<void> {
  // ユーザーからのキャンセル・中断の意図を最優先し、アクティブなセッションを破棄します。
  const normalizedText = text.trim();
  if (CANCELLATION_KEYWORDS.includes(normalizedText)) {
    await cancelSession(channel, lineUser, active, replyToken);
    return;
  }

  // 1000年先のAIの視座: "Global Intent Preemption" (グローバル意図の優先)
  // 現代のボットは「現在のステートマシンの質問に答えること」をユーザーに強要する（初歩的ミス）。
  // ユーザーが別のフォームのトリガーキーワードを入力した場合、それは「明確な意図の切り替え」である。
  // 古いコンテキストに縛り付けるのではなく、現在のセッションを放棄して直ちに新しい意図へ移行すべき。
  const newForm = await findFormByTrigger(channel.id, normalizedText);
  if (newForm && newForm.id !== active.form.id) {
    await switchForm(channel, lineUser, active, newForm, replyToken);
    return;
  }

  const outcome = await advanceSession(lineUser, active.form, active.session, {
    kind: 'text',
    text,
    messageId,
  });
  await eraseAnswerUnsentWhileSaving(channel, lineUser, messageId);
  await replyIfAny(channel, replyToken, outcome.replyMessages);
}

async function handleMessageEvent(
  channel: Channel,
  lineUser: LineUser | null,
  event: EventOf<'message'>,
): Promise<void> {
  const text = event.message.type === 'text' ? event.message.text : null;
  const recorded = await recordInboundEvent(
    channel,
    lineUser?.id ?? null,
    event,
    { messageType: event.message.type, text },
  );
  // unsend が先に処理されていた場合は、ここで本文を消す（handleUnsendEvent のコメントを参照）。
  // 重複で保存しなかったときも消す。最初の受信が保存の直後に失敗していても、本文を残さないため。
  // isRedelivery の付いた message の再送は processEvents が読み飛ばすので、ここには来ない
  const erased = await eraseUnsentMessage(channel.id, event.message.id);
  if (!recorded) return;
  // 取り消されたテキストは、回答・キャンセル・トリガーのどれとしても扱わず、返信もしない
  if (erased > 0) return;
  if (text === null || !lineUser) return;

  // 1. アクティブセッションがあれば advance
  const active = await findActiveSession(lineUser.id);
  if (active) {
    await handleActiveSessionText(
      channel,
      lineUser,
      active,
      { id: event.message.id, text },
      event.replyToken,
    );
    return;
  }

  // 2. trigger keyword に一致する form があれば新規セッション開始
  // 3. 該当なし: 自動応答はせず、受信ログだけ残す
  // (必要なら管理画面から手動で返信する運用 — 手動返信UIは Phase 2.5 で対応予定)
  const form = await findFormByTrigger(channel.id, text);
  if (!form) return;
  const outcome = await startSession(lineUser, form);
  await replyIfAny(channel, event.replyToken, outcome.replyMessages);
}

async function handlePostbackEvent(
  channel: Channel,
  lineUser: LineUser | null,
  event: EventOf<'postback'>,
): Promise<void> {
  if (!(await recordInboundEvent(channel, lineUser?.id ?? null, event))) return;

  if (!lineUser) return;
  const active = await findActiveSession(lineUser.id);
  if (!active) return;

  const outcome = await advanceSession(lineUser, active.form, active.session, {
    kind: 'postback',
    postbackData: event.postback.data,
  });
  await replyIfAny(channel, event.replyToken, outcome.replyMessages);
}

/**
 * follow / unfollow を記録し、ユーザーの followedAt / unfollowedAt を更新する。
 */
async function handleFollowStateEvent(
  channel: Channel,
  lineUser: LineUser | null,
  event: EventOf<'follow'> | EventOf<'unfollow'>,
): Promise<void> {
  // 再送されたイベントで日時を進めないよう、保存できたときだけ更新する
  if (!(await recordInboundEvent(channel, lineUser?.id ?? null, event))) return;
  if (!lineUser) return;

  await db
    .update(lineUsers)
    .set(
      event.type === 'follow'
        ? { followedAt: sql`now()`, unfollowedAt: null }
        : { unfollowedAt: sql`now()` },
    )
    .where(
      and(
        eq(lineUsers.lineChannelId, channel.id),
        eq(lineUsers.lineUserId, lineUser.lineUserId),
      ),
    );
}

/**
 * line_unsent_messages に取り消しが記録されたメッセージの行を、以後は管理画面で見られない状態にする。
 * 行は残して取り消された時刻を記録し、text を消して raw_event.message を id と type だけにする。
 * message の下には本文のほか、位置情報・ファイル名・メンション・引用の情報も入るため、キーを選んで消さない。
 * 取り消しの記録が無い、または行がまだ無いときは何もしない。本文を消した行の数を返す。
 * 消し残しは backup/erase-unsent-messages.sql が消し直すため、消す条件と消した後の形を変えるときは両方を直す。
 */
async function eraseUnsentMessage(
  channelId: string,
  messageId: string,
): Promise<number> {
  const message = sql`${inboundMessages.rawEvent} -> 'message'`;
  const updated = await db
    .update(inboundMessages)
    .set({
      text: null,
      rawEvent: sql`jsonb_set(${inboundMessages.rawEvent}, '{message}', jsonb_build_object('id', ${message} -> 'id', 'type', ${message} -> 'type'))`,
      unsentAt: sql`${lineUnsentMessages.unsentAt}`,
    })
    .where(
      and(
        eq(inboundMessages.lineChannelId, channelId),
        eq(inboundMessages.eventType, 'message'),
        sql`${lineMessageIdExpr(inboundMessages.rawEvent)} = ${messageId}`,
        eq(lineUnsentMessages.lineChannelId, channelId),
        eq(lineUnsentMessages.messageId, messageId),
      ),
    )
    .from(lineUnsentMessages)
    .returning({ id: inboundMessages.id });
  return updated.length;
}

/**
 * line_unsent_messages に取り消しが記録されたメッセージから保存した自由入力の回答を消す。
 * 項目名は残して値を null にする。回答の値は文字列だけなので、null は取り消された回答を表す。
 * 取り消しの記録が無い、またはその message.id から保存した回答が無いときは何もしない。
 * 消し残しは backup/erase-unsent-messages.sql が消し直すため、消す条件と消した後の形を変えるときは両方を直す。
 */
async function eraseUnsentAnswers(
  channelId: string,
  lineUserRowId: string,
  messageId: string,
): Promise<void> {
  const [unsent] = await db
    .select({ messageId: lineUnsentMessages.messageId })
    .from(lineUnsentMessages)
    .where(
      and(
        eq(lineUnsentMessages.lineChannelId, channelId),
        eq(lineUnsentMessages.messageId, messageId),
      ),
    )
    .limit(1);
  if (!unsent) return;

  // line_sessions を先に、別々の文で消す。セッションを確定する処理（lib/forms/engine.ts の finalize）は、
  // line_sessions の行をロックしてから回答を submissions に写す。先に line_sessions を更新すれば、
  // そのコミットを待った後の文で submissions を引くので、写されたばかりの回答も見つかる
  for (const table of [lineSessions, submissions]) {
    const fields = sql`(select array_agg(key) from jsonb_each_text(${table.answerMessageIds}) where value = ${messageId})`;
    await db
      .update(table)
      .set({
        answers: sql`${table.answers} || (select jsonb_object_agg(field, null::text) from unnest(${fields}) as field)`,
        answerMessageIds: sql`${table.answerMessageIds} - ${fields}`,
      })
      .where(
        and(eq(table.lineUserId, lineUserRowId), sql`${fields} is not null`),
      );
  }
}

/**
 * 回答を保存している間に unsend が処理されていた場合に、保存した回答を消す。
 * unsend の側は、まだコミットされていない回答を見つけられない（handleUnsendEvent のコメントを参照）。
 * 失敗しても回答は保存済みでステップも進んでいるため、返信は止めない。消し残しは日次の消し直しに任せる。
 */
async function eraseAnswerUnsentWhileSaving(
  channel: Channel,
  lineUser: LineUser,
  messageId: string,
): Promise<void> {
  try {
    await eraseUnsentAnswers(channel.id, lineUser.id, messageId);
  } catch (err) {
    logger.error('[line-webhook] failed to erase an unsent answer', {
      operation: 'line-webhook/erase-unsent-answer',
      err,
    });
  }
}

/**
 * 送信の取り消しを記録してから、取り消されたメッセージの本文と、そこから保存したフォームの回答を消す。
 * message と unsend は別の Webhook リクエストで届き、処理の順序は保証されない。
 * そのため取り消しを line_unsent_messages に残し、message の側も本文と回答を保存した後でこの記録を引く。
 * 両方が「書いてから読む」順になっているので、どちらの順で処理されても少なくとも一方が相手の書き込みを見つける。
 * 消去に失敗すると行に本文が残るが、受信メッセージの一覧 API はこの記録を見て本文を返さない。
 * 残った本文と回答は、日次のバックアップジョブがダンプの前に消し直す。
 */
async function handleUnsendEvent(
  channel: Channel,
  lineUser: LineUser | null,
  event: LineUnsendEvent,
): Promise<void> {
  const messageId = event.unsend?.messageId;
  if (typeof messageId !== 'string' || messageId === '') {
    throw new Error('LINE unsend event has no messageId');
  }
  if (!Number.isFinite(event.timestamp)) {
    throw new Error('LINE unsend event has no timestamp');
  }

  // 同じ unsend が再送されても、最初に取り消した時刻を残す
  await db
    .insert(lineUnsentMessages)
    .values({
      lineChannelId: channel.id,
      messageId,
      unsentAt: new Date(event.timestamp),
    })
    .onConflictDoNothing();

  const erased = await eraseUnsentMessage(channel.id, messageId);
  if (erased === 0) {
    // message の処理がまだ終わっていない場合は、message の側が後で本文を消す
    logger.info('[line-webhook] unsend recorded before the target message', {
      lineChannelId: channel.id,
      messageId,
    });
  }

  // 回答を保存するのは、利用者が分かる message だけ
  if (lineUser) await eraseUnsentAnswers(channel.id, lineUser.id, messageId);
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

  switch (event.type) {
    case 'message':
      return handleMessageEvent(channel, lineUser, event);
    case 'postback':
      return handlePostbackEvent(channel, lineUser, event);
    case 'follow':
    case 'unfollow':
      return handleFollowStateEvent(channel, lineUser, event);
    case 'unsend':
      return handleUnsendEvent(channel, lineUser, event);
    default: {
      // LineWebhookEvent に型を足して case を書き忘れると、ここで型エラーになる。
      // 型に無いイベント（join など）が実際に届いたときは、例外にせず何もしない
      const unhandled: never = event;
      return unhandled;
    }
  }
}
