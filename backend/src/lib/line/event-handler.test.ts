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
  lineUnsentMessages,
  submissions,
} from '../../schema.js';
import { handleLineEvent } from './event-handler.js';
import type { LineMessageEvent, LineUnsendEvent } from './types.js';

import { randomUUID } from 'node:crypto';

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
    // cascade で lineChannels, lineUsers, inboundMessages も消える
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it('saves a text message without auto-reply when no form matches', async () => {
    const channel = await getTestChannel();
    const event: LineMessageEvent = {
      type: 'message',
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

  it('throws when the unsend event has no messageId', async () => {
    const event = {
      type: 'unsend',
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
      source: { type: 'user', userId: TEST_USER_ID },
      unsend: { messageId: `m-${randomUUID()}` },
    } as unknown as LineUnsendEvent;

    await expect(handleLineEvent(channelA, event)).rejects.toThrow(
      'LINE unsend event has no timestamp',
    );
  });
});
