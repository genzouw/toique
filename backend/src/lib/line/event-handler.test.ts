import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq, and, sql } from 'drizzle-orm';
import db from '../../db.js';
import {
  lineChannels,
  lineUsers,
  inboundMessages,
  tenants,
  forms,
  lineSessions,
  lineUnsentMessages,
  submissions,
} from '../../schema.js';
import { handleLineEvent } from './event-handler.js';
import { advanceSession, findActiveSession } from '../forms/engine.js';
import { encodePostbackData } from '../forms/messages.js';
import { logger } from '../logger.js';
import { PLAN_LIMITS } from '../plan-config.js';
import type {
  LineFollowEvent,
  LineMessageEvent,
  LinePostbackEvent,
  LineUnsendEvent,
} from './types.js';

import { randomUUID } from 'node:crypto';

// 並行した入力や取り消しとの競合を再現するため、セッションを読む関数と進める関数を差し替えられるようにする。既定では本物を呼ぶ
vi.mock('../forms/engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../forms/engine.js')>();
  return {
    ...actual,
    findActiveSession: vi.fn(actual.findActiveSession),
    advanceSession: vi.fn(actual.advanceSession),
  };
});

const TEST_SECRET = 'sec';
const TEST_TOKEN = 'tok';
const TEST_USER_ID = 'Uxxxxxxxxxxxxxxx';

let tenantId: string;
let currentChannelId: string;

async function getTestChannel() {
  const [c] = await db
    .select()
    .from(lineChannels)
    .where(eq(lineChannels.channelId, currentChannelId))
    .limit(1);
  return c!;
}

describe('handleLineEvent', () => {
  beforeEach(async () => {
    const [t] = await db
      .insert(tenants)
      .values({ name: 'Evt Test' })
      .returning({ id: tenants.id });
    tenantId = t!.id;

    currentChannelId = `test-evt-channel-${randomUUID()}`;

    await db.insert(lineChannels).values({
      tenantId,
      channelId: currentChannelId,
      channelSecret: TEST_SECRET,
      channelAccessToken: TEST_TOKEN,
      displayName: 'EvtTest',
      isActive: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    // cascade で lineChannels, lineUsers, inboundMessages も消える
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it('saves a text message without auto-reply when no form matches', async () => {
    const channel = await getTestChannel();
    const event: LineMessageEvent = {
      type: 'message',
      webhookEventId: 'wh-rt-1',
      replyToken: 'rt-1',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message: { type: 'text', id: 'm1', text: 'hello world' },
    };

    await handleLineEvent(channel, event);

    const saved = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channel.id));
    expect(saved).toHaveLength(1);
    expect(saved[0]!.eventType).toBe('message');
    expect(saved[0]!.messageType).toBe('text');
    expect(saved[0]!.text).toBe('hello world');

    // エコー応答は廃止済み — フォーム未マッチ時は自動返信しない
    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('upserts a line_user record on first message', async () => {
    const channel = await getTestChannel();
    const event: LineMessageEvent = {
      type: 'message',
      webhookEventId: 'wh-rt-2',
      replyToken: 'rt-2',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message: { type: 'text', id: 'm2', text: 'hi' },
    };

    await handleLineEvent(channel, event);

    const users = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.lineChannelId, channel.id));
    expect(users).toHaveLength(1);
    expect(users[0]!.lineUserId).toBe(TEST_USER_ID);
  });

  it('アーカイブしたフォームの入力中のユーザーからのメッセージを、回答として登録しない', async () => {
    const channel = await getTestChannel();
    const [lineUser] = await db
      .insert(lineUsers)
      .values({ lineChannelId: channel.id, lineUserId: TEST_USER_ID })
      .returning();
    const [form] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channel.id,
        name: 'Archived Form',
        status: 'archived',
        triggerKeyword: 'start',
        schema: {
          steps: {
            s1: { type: 'text', field: 'f1', prompt: 'p', next: 'done' },
            done: { type: 'end', thanks: 'thanks' },
          },
          startStep: 's1',
        },
      })
      .returning();
    // 最後のステップで止まっている。フォームが公開中なら、次のメッセージで回答が登録される
    await db.insert(lineSessions).values({
      lineUserId: lineUser!.id,
      formId: form!.id,
      currentStep: 's1',
      status: 'in_progress',
      answers: {},
      expiresAt: new Date(Date.now() + 100000),
    });

    await handleLineEvent(channel, {
      type: 'message',
      webhookEventId: 'wh-rt-archived',
      replyToken: 'rt-archived',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message: {
        type: 'text',
        id: 'm-archived',
        text: '営業時間を教えてください',
      },
    });

    const subs = await db
      .select()
      .from(submissions)
      .where(eq(submissions.formId, form!.id));
    expect(subs).toHaveLength(0);
    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('期限切れのセッションが残っていても、トリガーキーワードで最初から開始し直す', async () => {
    const channel = await getTestChannel();
    const [lineUser] = await db
      .insert(lineUsers)
      .values({ lineChannelId: channel.id, lineUserId: TEST_USER_ID })
      .returning();
    const [form] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channel.id,
        name: 'Expiring Form',
        status: 'published',
        triggerKeyword: 'start',
        schema: {
          steps: {
            s1: { type: 'text', field: 'f1', prompt: 'first', next: 's2' },
            s2: { type: 'text', field: 'f2', prompt: 'second', next: 'done' },
            done: { type: 'end', thanks: 'thanks' },
          },
          startStep: 's1',
        },
      })
      .returning();
    await db.insert(lineSessions).values({
      lineUserId: lineUser!.id,
      formId: form!.id,
      currentStep: 's2',
      status: 'in_progress',
      answers: { f1: 'old' },
      expiresAt: new Date(Date.now() - 1000),
    });

    await handleLineEvent(channel, {
      type: 'message',
      webhookEventId: 'wh-rt-restart',
      replyToken: 'rt-restart',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message: { type: 'text', id: 'm-restart', text: 'start' },
    });

    const [session] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser!.id));
    expect(session!.status).toBe('in_progress');
    expect(session!.currentStep).toBe('s1');
    expect(session!.answers).toEqual({});
    expect(session!.expiresAt.getTime()).toBeGreaterThan(Date.now());
    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    const reqBody = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(reqBody.messages[0].text).toBe('first');
  });

  it('abandons active session on cancellation keywords (Fluid Context Switching)', async () => {
    const channel = await getTestChannel();

    // Create a line user manually
    const [lineUser] = await db
      .insert(lineUsers)
      .values({
        lineChannelId: channel.id,
        lineUserId: TEST_USER_ID,
      })
      .returning();

    // Create a dummy form
    const [form] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channel.id,
        name: 'Test Form',
        status: 'published',
        triggerKeyword: 'start',
        schema: {
          steps: { s1: { type: 'text', field: 'f1', next: 'end' } },
          startStep: 's1',
        },
      })
      .returning();

    // Start an active session
    await db.insert(lineSessions).values({
      lineUserId: lineUser!.id,
      formId: form!.id,
      currentStep: 's1',
      status: 'in_progress',
      answers: {},
      expiresAt: new Date(Date.now() + 100000),
    });

    const event: LineMessageEvent = {
      type: 'message',
      webhookEventId: 'wh-rt-cancel',
      replyToken: 'rt-cancel',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message: { type: 'text', id: 'm-cancel', text: ' キャンセル ' },
    };

    await handleLineEvent(channel, event);

    const session = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser!.id));
    expect(session[0]!.status).toBe('abandoned');

    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const callArgs = fetchMock.mock.calls[0];
    const reqBody = JSON.parse(callArgs![1].body);
    expect(reqBody.replyToken).toBe('rt-cancel');
    expect(reqBody.messages[0].text).toBe('現在の入力をキャンセルしました。');
  });

  it('abandons active session and starts a new one when a different form trigger is sent (Global Intent Preemption)', async () => {
    const channel = await getTestChannel();

    // Create a line user manually
    const [lineUser] = await db
      .insert(lineUsers)
      .values({
        lineChannelId: channel.id,
        lineUserId: TEST_USER_ID,
      })
      .returning();

    // Create Form A (Active)
    const [formA] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channel.id,
        name: 'Form A',
        status: 'published',
        triggerKeyword: 'form A',
        schema: {
          steps: {
            a1: { type: 'text', field: 'f1', prompt: 'Prompt A', next: 'end' },
          },
          startStep: 'a1',
        },
      })
      .returning();

    // Create Form B (New Intent)
    const [formB] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channel.id,
        name: 'Form B',
        status: 'published',
        triggerKeyword: 'form B',
        schema: {
          steps: {
            b1: { type: 'text', field: 'f2', prompt: 'Prompt B', next: 'end' },
          },
          startStep: 'b1',
        },
      })
      .returning();

    // Start an active session for Form A
    await db.insert(lineSessions).values({
      lineUserId: lineUser!.id,
      formId: formA!.id,
      currentStep: 'a1',
      status: 'in_progress',
      answers: {},
      expiresAt: new Date(Date.now() + 100000),
    });

    const event: LineMessageEvent = {
      type: 'message',
      webhookEventId: 'wh-rt-switch',
      replyToken: 'rt-switch',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message: { type: 'text', id: 'm-switch', text: ' form B ' },
    };

    await handleLineEvent(channel, event);

    // Verify Session A is abandoned
    const [sA] = await db
      .select()
      .from(lineSessions)
      .where(
        and(
          eq(lineSessions.lineUserId, lineUser!.id),
          eq(lineSessions.formId, formA!.id),
        ),
      );

    // Verify Session B is in progress
    const [sB] = await db
      .select()
      .from(lineSessions)
      .where(
        and(
          eq(lineSessions.lineUserId, lineUser!.id),
          eq(lineSessions.formId, formB!.id),
        ),
      );

    expect(sA?.status).toBe('abandoned');
    expect(sB?.status).toBe('in_progress');
    expect(sB?.currentStep).toBe('b1');

    // Verify reply for new form is sent
    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const callArgs = fetchMock.mock.calls[0];
    const reqBody = JSON.parse(callArgs![1].body);
    expect(reqBody.replyToken).toBe('rt-switch');
    expect(reqBody.messages[0].text).toBe('Prompt B');
  });
  // s1 → s2 → end の 3 ステップのフォームで、s1 に進行中のセッションを作る
  async function seedSessionAtFirstStep(channelRowId: string) {
    const [lineUser] = await db
      .insert(lineUsers)
      .values({ lineChannelId: channelRowId, lineUserId: TEST_USER_ID })
      .returning();
    const [form] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channelRowId,
        name: 'Two Steps',
        status: 'published',
        triggerKeyword: 'two steps',
        schema: {
          startStep: 's1',
          steps: {
            s1: { type: 'text', field: 'f1', prompt: 'Prompt 1', next: 's2' },
            s2: { type: 'text', field: 'f2', prompt: 'Prompt 2', next: 'end' },
            end: { type: 'end', thanks: 'Thanks' },
          },
        },
      })
      .returning();
    await db.insert(lineSessions).values({
      lineUserId: lineUser!.id,
      formId: form!.id,
      currentStep: 's1',
      status: 'in_progress',
      answers: {},
      expiresAt: new Date(Date.now() + 100000),
    });
    return lineUser!;
  }

  function textEvent(webhookEventId: string, text: string): LineMessageEvent {
    return {
      type: 'message',
      webhookEventId,
      replyToken: `rt-${webhookEventId}`,
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message: { type: 'text', id: `m-${webhookEventId}`, text },
    };
  }

  it('processes a redelivered event only once', async () => {
    const channel = await getTestChannel();
    const lineUser = await seedSessionAtFirstStep(channel.id);
    const event = textEvent('wh-redelivered', 'answer');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await handleLineEvent(channel, event);
    await handleLineEvent(channel, event);

    // 処理しなかった 2 回目をログに残す
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      '[line-webhook] skipped duplicate event',
      {
        lineChannelId: channel.id,
        webhookEventId: 'wh-redelivered',
        eventType: 'message',
      },
    );

    const saved = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channel.id));
    expect(saved).toHaveLength(1);
    expect(saved[0]!.webhookEventId).toBe('wh-redelivered');

    // 2 回目も処理されると s2 の回答として扱われ、フォームが完了してしまう
    const [session] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser.id));
    expect(session!.status).toBe('in_progress');
    expect(session!.currentStep).toBe('s2');
    expect(session!.answers).toEqual({ f1: 'answer' });

    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('processes the same event only once when both deliveries arrive concurrently', async () => {
    const channel = await getTestChannel();
    const lineUser = await seedSessionAtFirstStep(channel.id);
    const event = textEvent('wh-concurrent', 'answer');

    await Promise.all([
      handleLineEvent(channel, event),
      handleLineEvent(channel, event),
    ]);

    const saved = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channel.id));
    expect(saved).toHaveLength(1);

    const [session] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser.id));
    expect(session!.currentStep).toBe('s2');

    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('processes events with different webhookEventIds separately', async () => {
    const channel = await getTestChannel();
    const lineUser = await seedSessionAtFirstStep(channel.id);

    await handleLineEvent(channel, textEvent('wh-first', 'one'));
    await handleLineEvent(channel, textEvent('wh-second', 'two'));

    const saved = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channel.id));
    expect(saved).toHaveLength(2);

    const [session] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser.id));
    expect(session!.status).toBe('completed');
    expect(session!.answers).toEqual({ f1: 'one', f2: 'two' });
  });

  it('does not update followedAt again for a redelivered follow event', async () => {
    const channel = await getTestChannel();
    const event: LineFollowEvent = {
      type: 'follow',
      webhookEventId: 'wh-follow',
      replyToken: 'rt-follow',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
    };

    await handleLineEvent(channel, event);
    // 2 回目の処理で now() に更新されたら分かるよう、過去の時刻に置き換えておく
    const followedAt = new Date('2026-01-01T00:00:00Z');
    await db
      .update(lineUsers)
      .set({ followedAt })
      .where(eq(lineUsers.lineChannelId, channel.id));

    await handleLineEvent(channel, event);
    const [user] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.lineChannelId, channel.id));
    expect(user!.followedAt).toEqual(followedAt);

    const saved = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channel.id));
    expect(saved).toHaveLength(1);
  });

  it('records followedAt on follow and unfollowedAt on unfollow', async () => {
    const channel = await getTestChannel();
    const source = { type: 'user' as const, userId: TEST_USER_ID };
    const findUser = async () => {
      const [user] = await db
        .select()
        .from(lineUsers)
        .where(eq(lineUsers.lineChannelId, channel.id));
      return user!;
    };

    await handleLineEvent(channel, {
      type: 'follow',
      webhookEventId: 'wh-follow-state-1',
      replyToken: 'rt-follow',
      source,
      timestamp: Date.now(),
    });
    const followed = await findUser();
    expect(followed.followedAt).toBeInstanceOf(Date);
    expect(followed.unfollowedAt).toBeNull();

    await handleLineEvent(channel, {
      type: 'unfollow',
      webhookEventId: 'wh-follow-state-2',
      source,
      timestamp: Date.now(),
    });
    const unfollowed = await findUser();
    expect(unfollowed.unfollowedAt).toBeInstanceOf(Date);
    expect(unfollowed.followedAt).toEqual(followed.followedAt);
  });

  it('rejects an event without webhookEventId and saves nothing', async () => {
    const channel = await getTestChannel();
    const event = {
      ...textEvent('unused', 'hello'),
      webhookEventId: undefined,
    } as unknown as LineMessageEvent;

    await expect(handleLineEvent(channel, event)).rejects.toThrow(
      'LINE webhook event has no webhookEventId',
    );

    const saved = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channel.id));
    expect(saved).toHaveLength(0);
  });

  it('processes a redelivered postback event only once', async () => {
    const channel = await getTestChannel();
    const [lineUser] = await db
      .insert(lineUsers)
      .values({ lineChannelId: channel.id, lineUserId: TEST_USER_ID })
      .returning();
    const [form] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channel.id,
        name: 'Choice',
        status: 'published',
        triggerKeyword: 'choice',
        schema: {
          startStep: 'c1',
          steps: {
            c1: {
              type: 'choice',
              field: 'color',
              prompt: 'Pick a color',
              choices: [
                { label: 'Red', value: 'red', next: 's2' },
                { label: 'Blue', value: 'blue', next: 's2' },
              ],
            },
            s2: { type: 'text', field: 'f2', prompt: 'Prompt 2', next: 'end' },
            end: { type: 'end', thanks: 'Thanks' },
          },
        },
      })
      .returning();
    await db.insert(lineSessions).values({
      lineUserId: lineUser!.id,
      formId: form!.id,
      currentStep: 'c1',
      status: 'in_progress',
      answers: {},
      expiresAt: new Date(Date.now() + 100000),
    });
    const event: LinePostbackEvent = {
      type: 'postback',
      webhookEventId: 'wh-postback',
      replyToken: 'rt-postback',
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      postback: { data: encodePostbackData('c1', 'red') },
    };

    await handleLineEvent(channel, event);
    await handleLineEvent(channel, event);

    const saved = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channel.id));
    expect(saved).toHaveLength(1);

    const [session] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser!.id));
    expect(session!.currentStep).toBe('s2');
    expect(session!.answers).toEqual({ color: 'red' });

    // 2 回目も処理されると、s2 では postback を解釈できず質問を送り直す
    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 「form B」をトリガーにする 1 ステップのフォームを作る
  async function seedFormB(channelRowId: string) {
    const [formB] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channelRowId,
        name: 'Form B',
        status: 'published',
        triggerKeyword: 'form B',
        schema: {
          startStep: 'b1',
          steps: {
            b1: { type: 'text', field: 'fb', prompt: 'Prompt B', next: 'end' },
          },
        },
      })
      .returning();
    return formB!;
  }

  // findActiveSession が進行中のセッションを読んだ直後に、並行した入力がそれを確定した状態を作る
  function completeActiveSessionRightAfterRead(
    afterComplete?: () => Promise<void>,
  ) {
    vi.mocked(findActiveSession).mockImplementationOnce(
      async (lineUserRowId) => {
        const actual =
          await vi.importActual<typeof import('../forms/engine.js')>(
            '../forms/engine.js',
          );
        const stale = await actual.findActiveSession(lineUserRowId);
        await db
          .update(lineSessions)
          .set({ status: 'completed' })
          .where(eq(lineSessions.lineUserId, lineUserRowId));
        await afterComplete?.();
        return stale;
      },
    );
  }

  it('starts the triggered form even if a concurrent answer completed the active session first', async () => {
    const channel = await getTestChannel();
    const lineUser = await seedSessionAtFirstStep(channel.id);
    const formB = await seedFormB(channel.id);
    completeActiveSessionRightAfterRead();
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await handleLineEvent(channel, textEvent('wh-trigger-b', 'form B'));

    // 新しいフォームを始めたので、打ち切ったとは残さない
    expect(info).not.toHaveBeenCalledWith(
      '[line-webhook] skipped input superseded by a concurrent input',
      expect.anything(),
    );

    const sessions = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser.id));
    const sB = sessions.find((s) => s.formId === formB.id);
    expect(sB?.status).toBe('in_progress');
    expect(sB?.currentStep).toBe('b1');
    // 確定したセッションを abandoned で上書きしない
    expect(sessions.find((s) => s.formId !== formB.id)?.status).toBe(
      'completed',
    );

    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqBody = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(reqBody.messages[0].text).toBe('Prompt B');
  });

  it('does not restart the triggered form if another input already started it', async () => {
    const channel = await getTestChannel();
    const lineUser = await seedSessionAtFirstStep(channel.id);
    const formB = await seedFormB(channel.id);
    // 同時に届いた別の入力が、先に B を始めて回答を 1 つ進めた状態
    completeActiveSessionRightAfterRead(async () => {
      await db.insert(lineSessions).values({
        lineUserId: lineUser.id,
        formId: formB.id,
        currentStep: 'b1',
        status: 'in_progress',
        answers: { kept: 'yes' },
        expiresAt: new Date(Date.now() + 100000),
      });
    });

    const [sA] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser.id));
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await handleLineEvent(channel, textEvent('wh-trigger-b-2', 'form B'));

    // 返信しなかった理由を後から追えるよう、打ち切ったことを残す
    expect(info).toHaveBeenCalledWith(
      '[line-webhook] skipped input superseded by a concurrent input',
      { lineUserId: lineUser.id, sessionId: sA!.id, reason: 'trigger' },
    );

    const [sB] = await db
      .select()
      .from(lineSessions)
      .where(
        and(
          eq(lineSessions.lineUserId, lineUser.id),
          eq(lineSessions.formId, formB.id),
        ),
      );
    expect(sB?.answers).toEqual({ kept: 'yes' });

    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('does not reply to a cancellation if a concurrent answer completed the active session first', async () => {
    const channel = await getTestChannel();
    const lineUser = await seedSessionAtFirstStep(channel.id);
    const [sA] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUser.id));
    completeActiveSessionRightAfterRead();
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await handleLineEvent(channel, textEvent('wh-cancel-late', 'キャンセル'));

    // 確定したセッションを abandoned で上書きしない
    const [session] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.id, sA!.id));
    expect(session!.status).toBe('completed');

    // 返信しなかった理由を後から追えるよう、打ち切ったことを残す
    expect(info).toHaveBeenCalledWith(
      '[line-webhook] skipped input superseded by a concurrent input',
      { lineUserId: lineUser.id, sessionId: sA!.id, reason: 'cancel' },
    );

    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});

describe('handleLineEvent (unsend)', () => {
  let unsendTenantId: string;
  let channelA: typeof lineChannels.$inferSelect;
  let channelB: typeof lineChannels.$inferSelect;

  async function insertChannel(label: string) {
    const [c] = await db
      .insert(lineChannels)
      .values({
        tenantId: unsendTenantId,
        channelId: `test-unsend-${label}-${randomUUID()}`,
        channelSecret: TEST_SECRET,
        channelAccessToken: TEST_TOKEN,
        displayName: `Unsend ${label}`,
        isActive: true,
      })
      .returning();
    return c!;
  }

  function messageEvent(
    message: LineMessageEvent['message'],
  ): LineMessageEvent {
    return {
      type: 'message',
      webhookEventId: `wh-${randomUUID()}`,
      replyToken: `rt-${message.id}`,
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      message,
    };
  }

  // 取り消した時刻。処理した時刻ではなくこの値が unsent_at に入ることを確かめるため、現在時刻から離しておく
  const UNSENT_AT = new Date('2026-01-02T03:04:05.678Z');

  function unsendEvent(
    messageId: string,
    unsentAt: Date = UNSENT_AT,
  ): LineUnsendEvent {
    return {
      type: 'unsend',
      webhookEventId: `wh-${randomUUID()}`,
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: unsentAt.getTime(),
      unsend: { messageId },
    };
  }

  async function findMessage(
    channelRowId: string,
    messageId: string,
  ): Promise<typeof inboundMessages.$inferSelect> {
    const rows = await db
      .select()
      .from(inboundMessages)
      .where(eq(inboundMessages.lineChannelId, channelRowId));
    const row = rows.find(
      (r) =>
        (r.rawEvent as { message?: { id?: string } }).message?.id === messageId,
    );
    if (!row) throw new Error(`message ${messageId} not found`);
    return row;
  }

  beforeEach(async () => {
    const [t] = await db
      .insert(tenants)
      .values({ name: 'Unsend Test' })
      .returning({ id: tenants.id });
    unsendTenantId = t!.id;
    channelA = await insertChannel('a');
    channelB = await insertChannel('b');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await db.delete(tenants).where(eq(tenants.id, unsendTenantId));
  });

  it('removes the text from text and raw_event and records unsent_at', async () => {
    const messageId = `m-${randomUUID()}`;
    const keptId = `m-${randomUUID()}`;
    await handleLineEvent(
      channelA,
      messageEvent({ type: 'text', id: messageId, text: '090-1234-5678' }),
    );
    await handleLineEvent(
      channelA,
      messageEvent({ type: 'text', id: keptId, text: 'keep me' }),
    );

    await handleLineEvent(channelA, unsendEvent(messageId));

    const unsent = await findMessage(channelA.id, messageId);
    expect(unsent.text).toBeNull();
    expect(unsent.unsentAt).toEqual(UNSENT_AT);
    expect(JSON.stringify(unsent.rawEvent)).not.toContain('090-1234-5678');
    expect((unsent.rawEvent as { message: unknown }).message).toEqual({
      id: messageId,
      type: 'text',
    });
    // イベントの外枠は残る
    expect((unsent.rawEvent as { type: string }).type).toBe('message');

    // 同じチャネルの別のメッセージは変わらない
    const kept = await findMessage(channelA.id, keptId);
    expect(kept.text).toBe('keep me');
    expect(kept.unsentAt).toBeNull();
    expect((kept.rawEvent as { message: { text: string } }).message.text).toBe(
      'keep me',
    );
  });

  it('does not touch a row with the same messageId in another channel', async () => {
    const messageId = `m-${randomUUID()}`;
    await handleLineEvent(
      channelA,
      messageEvent({ type: 'text', id: messageId, text: 'in channel A' }),
    );
    await handleLineEvent(
      channelB,
      messageEvent({ type: 'text', id: messageId, text: 'in channel B' }),
    );

    await handleLineEvent(channelA, unsendEvent(messageId));

    const other = await findMessage(channelB.id, messageId);
    expect(other.text).toBe('in channel B');
    expect(other.unsentAt).toBeNull();
    expect((other.rawEvent as { message: { text: string } }).message.text).toBe(
      'in channel B',
    );
    expect((await findMessage(channelA.id, messageId)).text).toBeNull();
  });

  it('removes non-text message details such as address and coordinates', async () => {
    const messageId = `m-${randomUUID()}`;
    await handleLineEvent(
      channelA,
      messageEvent({
        type: 'location',
        id: messageId,
        address: '東京都千代田区千代田1-1',
        latitude: 35.685,
        longitude: 139.7528,
      }),
    );

    await handleLineEvent(channelA, unsendEvent(messageId));

    const unsent = await findMessage(channelA.id, messageId);
    expect((unsent.rawEvent as { message: unknown }).message).toEqual({
      id: messageId,
      type: 'location',
    });
    expect(unsent.messageType).toBe('location');
    expect(unsent.unsentAt).toEqual(UNSENT_AT);
  });

  it('keeps the first unsent_at when the same unsend is delivered twice', async () => {
    const messageId = `m-${randomUUID()}`;
    await handleLineEvent(
      channelA,
      messageEvent({ type: 'text', id: messageId, text: 'twice' }),
    );
    await handleLineEvent(channelA, unsendEvent(messageId, UNSENT_AT));
    await handleLineEvent(
      channelA,
      unsendEvent(messageId, new Date(UNSENT_AT.getTime() + 60_000)),
    );

    expect((await findMessage(channelA.id, messageId)).unsentAt).toEqual(
      UNSENT_AT,
    );
  });

  it('erases a message whose unsend was handled before the message itself', async () => {
    const messageId = `m-${randomUUID()}`;
    vi.spyOn(console, 'info').mockImplementation(() => {});

    await handleLineEvent(channelA, unsendEvent(messageId));
    await handleLineEvent(
      channelA,
      messageEvent({ type: 'text', id: messageId, text: '090-1234-5678' }),
    );

    const unsent = await findMessage(channelA.id, messageId);
    expect(unsent.text).toBeNull();
    expect(unsent.unsentAt).toEqual(UNSENT_AT);
    expect((unsent.rawEvent as { message: unknown }).message).toEqual({
      id: messageId,
      type: 'text',
    });
  });

  it('does not erase a message in another channel whose id matches an earlier unsend', async () => {
    const messageId = `m-${randomUUID()}`;
    vi.spyOn(console, 'info').mockImplementation(() => {});

    await handleLineEvent(channelA, unsendEvent(messageId));
    await handleLineEvent(
      channelB,
      messageEvent({ type: 'text', id: messageId, text: 'in channel B' }),
    );

    const other = await findMessage(channelB.id, messageId);
    expect(other.text).toBe('in channel B');
    expect(other.unsentAt).toBeNull();
  });

  it('records the unsend when no message matches yet and leaves other rows unchanged', async () => {
    const keptId = `m-${randomUUID()}`;
    const missingId = `m-${randomUUID()}`;
    await handleLineEvent(
      channelA,
      messageEvent({ type: 'text', id: keptId, text: 'unrelated' }),
    );
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    await handleLineEvent(channelA, unsendEvent(missingId));

    expect(info).toHaveBeenCalledTimes(1);
    expect((await findMessage(channelA.id, keptId)).text).toBe('unrelated');
    const recorded = await db
      .select()
      .from(lineUnsentMessages)
      .where(
        and(
          eq(lineUnsentMessages.lineChannelId, channelA.id),
          eq(lineUnsentMessages.messageId, missingId),
        ),
      );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.unsentAt).toEqual(UNSENT_AT);
  });

  describe('フォームの回答', () => {
    // 自由入力の name・phone に続けて、選択肢の color を答えると完了するフォーム
    const schema = {
      startStep: 'name',
      steps: {
        name: { type: 'text', field: 'name', prompt: '名前', next: 'phone' },
        phone: { type: 'text', field: 'phone', prompt: '電話', next: 'color' },
        color: {
          type: 'choice',
          field: 'color',
          prompt: '色',
          choices: [{ label: '赤色', value: 'red', next: 'end' }],
        },
        end: { type: 'end', thanks: '完了' },
      },
    };

    async function seedForm(channelRowId: string) {
      const [form] = await db
        .insert(forms)
        .values({
          tenantId: unsendTenantId,
          lineChannelId: channelRowId,
          name: 'Unsend Form',
          status: 'published',
          triggerKeyword: '開始',
          schema,
        })
        .returning();
      return form!;
    }

    /** テキストを 1 通送り、その message.id を返す */
    async function send(
      channel: typeof lineChannels.$inferSelect,
      text: string,
      userId = TEST_USER_ID,
      id = `m-${randomUUID()}`,
    ) {
      await handleLineEvent(channel, {
        ...messageEvent({ type: 'text', id, text }),
        source: { type: 'user', userId },
      });
      return id;
    }

    async function storedSession(formId: string) {
      const rows = await db
        .select()
        .from(lineSessions)
        .where(eq(lineSessions.formId, formId));
      expect(rows).toHaveLength(1);
      return rows[0]!;
    }

    async function storedSubmissions(formId: string) {
      return db
        .select()
        .from(submissions)
        .where(eq(submissions.formId, formId));
    }

    function repliedTexts() {
      const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
      return fetchMock.mock.calls.map(
        (call) => JSON.parse(call[1].body).messages[0].text as string,
      );
    }

    it('入力中の回答のうち、取り消されたメッセージの項目だけを null にする', async () => {
      const form = await seedForm(channelA.id);
      await send(channelA, '開始');
      // 同じ文字列の別の回答は消さない
      const nameId = await send(channelA, '同じ文字列');
      const phoneId = await send(channelA, '同じ文字列');

      await handleLineEvent(channelA, unsendEvent(nameId));

      const session = await storedSession(form.id);
      expect(session.answers).toEqual({ name: null, phone: '同じ文字列' });
      expect(session.answerMessageIds).toEqual({ phone: phoneId });
      // 入力は続けられる
      expect(session.status).toBe('in_progress');
      expect(session.currentStep).toBe('color');
    });

    it('完了済みの回答も、セッションと submissions の両方から消す', async () => {
      const form = await seedForm(channelA.id);
      await send(channelA, '開始');
      await send(channelA, '山田');
      const phoneId = await send(channelA, '090-1234-5678');
      await send(channelA, '赤色');

      await handleLineEvent(channelA, unsendEvent(phoneId));
      // 再送された unsend を処理しても結果は変わらない
      await handleLineEvent(channelA, unsendEvent(phoneId));

      const answers = { name: '山田', phone: null, color: 'red' };
      expect((await storedSession(form.id)).answers).toEqual(answers);
      const subs = await storedSubmissions(form.id);
      expect(subs).toHaveLength(1);
      expect(subs[0]!.answers).toEqual(answers);
      expect(Object.keys(subs[0]!.answerMessageIds)).toEqual(['name']);
    });

    it('セッションが始め直された後でも、前に完了した回答から消す', async () => {
      const form = await seedForm(channelA.id);
      await send(channelA, '開始');
      const firstNameId = await send(channelA, '山田');
      await send(channelA, '090');
      await send(channelA, '赤色');
      await send(channelA, '開始');
      await send(channelA, '佐藤');

      await handleLineEvent(channelA, unsendEvent(firstNameId));

      expect((await storedSession(form.id)).answers).toEqual({ name: '佐藤' });
      const [sub] = await storedSubmissions(form.id);
      expect(sub!.answers).toEqual({ name: null, phone: '090', color: 'red' });
    });

    it('受付上限を超えて submissions に登録されなかった回答も、セッションから消す', async () => {
      const form = await seedForm(channelA.id);
      await send(channelA, '開始');
      const nameId = await send(channelA, '山田');
      await send(channelA, '090');
      const { lineUserId } = await storedSession(form.id);
      const limit = PLAN_LIMITS.free.submissionsPerMonth;
      await db.insert(submissions).values(
        Array.from({ length: limit }, () => ({
          tenantId: unsendTenantId,
          formId: form.id,
          lineUserId,
          answers: {},
        })),
      );
      await send(channelA, '赤色');
      expect(await storedSubmissions(form.id)).toHaveLength(limit);

      await handleLineEvent(channelA, unsendEvent(nameId));

      const session = await storedSession(form.id);
      expect(session.status).toBe('completed');
      expect(session.answers).toEqual({
        name: null,
        phone: '090',
        color: 'red',
      });
    });

    it('別のチャネル・別の利用者の、同じ message.id の回答は消さない', async () => {
      const formA = await seedForm(channelA.id);
      const formB = await seedForm(channelB.id);
      const messageId = `m-${randomUUID()}`;
      await send(channelA, '開始', 'U-other');
      await send(channelA, 'A の別の利用者', 'U-other', messageId);
      await send(channelB, '開始');
      await send(channelB, 'B の利用者', TEST_USER_ID, messageId);

      await handleLineEvent(channelA, unsendEvent(messageId));

      expect((await storedSession(formA.id)).answers).toEqual({
        name: 'A の別の利用者',
      });
      expect((await storedSession(formB.id)).answers).toEqual({
        name: 'B の利用者',
      });
    });

    it.each([
      ['回答', '090-1234-5678'],
      ['キャンセル', 'キャンセル'],
      ['別のフォームのトリガー', '別のフォーム'],
    ])(
      '先に取り消されたテキストは、%sとして扱わず返信もしない',
      async (_, text) => {
        vi.spyOn(console, 'info').mockImplementation(() => {});
        const form = await seedForm(channelA.id);
        await db.insert(forms).values({
          tenantId: unsendTenantId,
          lineChannelId: channelA.id,
          name: 'Other Form',
          status: 'published',
          triggerKeyword: '別のフォーム',
          schema,
        });
        await send(channelA, '開始');
        const messageId = `m-${randomUUID()}`;

        await handleLineEvent(channelA, unsendEvent(messageId));
        await send(channelA, text, TEST_USER_ID, messageId);

        // storedSession は、別のフォームのセッションが無いことも確かめる
        const session = await storedSession(form.id);
        expect(session.status).toBe('in_progress');
        expect(session.currentStep).toBe('name');
        expect(session.answers).toEqual({});
        expect(repliedTexts()).toEqual(['名前']);
      },
    );

    // message の処理が本文を保存してから回答を保存するまでの間に、unsend の処理が終わった状態を作る
    function unsendBeforeAnswerIsSaved(messageId: string) {
      vi.mocked(findActiveSession).mockImplementationOnce(async (...args) => {
        const actual =
          await vi.importActual<typeof import('../forms/engine.js')>(
            '../forms/engine.js',
          );
        const active = await actual.findActiveSession(...args);
        await handleLineEvent(channelA, unsendEvent(messageId));
        return active;
      });
    }

    it('回答を保存する直前に取り消されても、保存した回答を消してから次の質問を返す', async () => {
      const form = await seedForm(channelA.id);
      await send(channelA, '開始');
      const messageId = `m-${randomUUID()}`;
      unsendBeforeAnswerIsSaved(messageId);

      await send(channelA, '山田', TEST_USER_ID, messageId);

      const session = await storedSession(form.id);
      expect(session.answers).toEqual({ name: null });
      expect(session.answerMessageIds).toEqual({});
      expect(repliedTexts()).toEqual(['名前', '電話']);
    });

    it('保存した回答の消去に失敗しても、エラーを記録して次の質問を返す', async () => {
      await seedForm(channelA.id);
      await send(channelA, '開始');
      const messageId = `m-${randomUUID()}`;
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const failure = new Error('connection lost');
      vi.mocked(advanceSession).mockImplementationOnce(async (...args) => {
        const actual =
          await vi.importActual<typeof import('../forms/engine.js')>(
            '../forms/engine.js',
          );
        const outcome = await actual.advanceSession(...args);
        // この後に最初に実行する select が、取り消しの記録の確認になる
        vi.spyOn(db, 'select').mockImplementationOnce(() => {
          throw failure;
        });
        return outcome;
      });

      await send(channelA, '山田', TEST_USER_ID, messageId);

      expect(error).toHaveBeenCalledWith(
        '[line-webhook] failed to erase an unsent answer',
        { operation: 'line-webhook/erase-unsent-answer', err: failure },
      );
      expect(repliedTexts()).toEqual(['名前', '電話']);
    });

    type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

    /**
     * hold が行をロックしている間に start を始める。start がロックを待ち始めてから、
     * 同じトランザクションで beforeCommit を実行してコミットする
     */
    async function runWhileLocked(
      hold: (tx: Tx) => Promise<unknown>,
      start: () => Promise<void>,
      beforeCommit?: (tx: Tx) => Promise<unknown>,
    ) {
      let pending!: Promise<void>;
      await db.transaction(async (tx) => {
        await hold(tx);
        const [holder] = await tx.execute(sql`select pg_backend_pid() as pid`);
        pending = start();
        // pg_stat_activity はトランザクション内では内容が固定されるため、tx の外から見る
        await vi.waitFor(async () => {
          const waiting = await db.execute(
            sql`select 1 from pg_stat_activity
                where ${holder!.pid}::int = any(pg_blocking_pids(pid))`,
          );
          expect(waiting).toHaveLength(1);
        });
        await beforeCommit?.(tx);
      });
      await pending;
    }

    it('セッションの確定と並行した取り消しは、確定を待って submissions からも消す', async () => {
      const form = await seedForm(channelA.id);
      await send(channelA, '開始');
      const nameId = await send(channelA, '山田');
      const session = await storedSession(form.id);

      // engine.ts の finalize と同じ順で書く。submissions への INSERT は外部キーで line_users の行もロックし、
      // 取り消しの処理を手前で待たせるため、取り消しの処理がセッションの行を待ち始めた後に行う
      await runWhileLocked(
        (tx) =>
          tx
            .update(lineSessions)
            .set({ status: 'completed' })
            .where(eq(lineSessions.id, session.id)),
        () => handleLineEvent(channelA, unsendEvent(nameId)),
        (tx) =>
          tx.insert(submissions).values({
            tenantId: unsendTenantId,
            formId: form.id,
            lineUserId: session.lineUserId,
            answers: session.answers,
            answerMessageIds: session.answerMessageIds,
          }),
      );

      expect((await storedSession(form.id)).answers).toEqual({ name: null });
      const [sub] = await storedSubmissions(form.id);
      expect(sub!.answers).toEqual({ name: null });
    });

    it('取り消しの処理が待つ間に答え直された項目は、新しい回答を消さない', async () => {
      const form = await seedForm(channelA.id);
      await send(channelA, '開始');
      const nameId = await send(channelA, '山田');
      const session = await storedSession(form.id);
      const reanswered = {
        answers: { name: '佐藤' },
        answerMessageIds: { name: 'm-new' },
      };

      await runWhileLocked(
        (tx) =>
          tx
            .update(lineSessions)
            .set(reanswered)
            .where(eq(lineSessions.id, session.id)),
        () => handleLineEvent(channelA, unsendEvent(nameId)),
      );

      expect(await storedSession(form.id)).toMatchObject(reanswered);
    });
  });

  it('throws when the unsend event has no messageId', async () => {
    const event = {
      type: 'unsend',
      webhookEventId: `wh-${randomUUID()}`,
      source: { type: 'user', userId: TEST_USER_ID },
      timestamp: Date.now(),
      unsend: {},
    } as unknown as LineUnsendEvent;

    await expect(handleLineEvent(channelA, event)).rejects.toThrow(
      'LINE unsend event has no messageId',
    );
  });

  it('throws when the unsend event has no timestamp', async () => {
    const event = {
      type: 'unsend',
      webhookEventId: `wh-${randomUUID()}`,
      source: { type: 'user', userId: TEST_USER_ID },
      unsend: { messageId: `m-${randomUUID()}` },
    } as unknown as LineUnsendEvent;

    await expect(handleLineEvent(channelA, event)).rejects.toThrow(
      'LINE unsend event has no timestamp',
    );
  });
});
