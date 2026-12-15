import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq, and } from 'drizzle-orm';
import db from '../../db.js';
import {
  lineChannels,
  lineUsers,
  inboundMessages,
  tenants,
  forms,
  lineSessions,
  submissions,
} from '../../schema.js';
import { handleLineEvent } from './event-handler.js';
import { findActiveSession } from '../forms/engine.js';
import { encodePostbackData } from '../forms/messages.js';
import { logger } from '../logger.js';
import type {
  LineFollowEvent,
  LineMessageEvent,
  LinePostbackEvent,
} from './types.js';

import { randomUUID } from 'node:crypto';

// 並行した入力との競合を再現するため、findActiveSession だけを差し替えられるようにする。既定では本物を呼ぶ
vi.mock('../forms/engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../forms/engine.js')>();
  return { ...actual, findActiveSession: vi.fn(actual.findActiveSession) };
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
