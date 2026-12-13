import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import db from '../../db.js';
import {
  tenants,
  lineChannels,
  lineUsers,
  forms,
  lineSessions,
  submissions,
} from '../../schema.js';
import {
  startSession,
  advanceSession,
  findActiveSession,
  findFormByTrigger,
} from './engine.js';
import { encodePostbackData } from './messages.js';
import type { FormSchema } from './types.js';
import { logger } from '../logger.js';

const sampleSchema: FormSchema = {
  startStep: 'category',
  steps: {
    category: {
      type: 'choice',
      prompt: 'カテゴリを選んでください',
      field: 'category',
      choices: [
        { label: '時計', value: 'watch', next: 'brand' },
        { label: 'バッグ', value: 'bag', next: 'brand' },
      ],
    },
    brand: {
      type: 'text',
      prompt: 'ブランド名を教えてください',
      field: 'brand',
      next: 'complete',
    },
    complete: {
      type: 'end',
      thanks: 'ありがとうございました',
    },
  },
};

let tenantId: string;
let channelRowId: string;
let lineUserRowId: string;
let formId: string;
let formId2: string;

async function seed() {
  const [t] = await db
    .insert(tenants)
    .values({ name: 'Engine Test' })
    .returning({ id: tenants.id });
  tenantId = t!.id;

  const [ch] = await db
    .insert(lineChannels)
    .values({
      tenantId,
      channelId: 'engine-test-ch',
      channelSecret: 's',
      channelAccessToken: 't',
      displayName: 'Engine Test',
    })
    .returning({ id: lineChannels.id });
  channelRowId = ch!.id;

  const [u] = await db
    .insert(lineUsers)
    .values({
      lineChannelId: channelRowId,
      lineUserId: 'U-engine-test',
    })
    .returning({ id: lineUsers.id });
  lineUserRowId = u!.id;

  const [f] = await db
    .insert(forms)
    .values({
      tenantId,
      lineChannelId: channelRowId,
      name: '査定',
      status: 'published',
      triggerKeyword: '査定',
      schema: sampleSchema as unknown as Record<string, unknown>,
    })
    .returning({ id: forms.id });
  formId = f!.id;

  const [f2] = await db
    .insert(forms)
    .values({
      tenantId,
      lineChannelId: channelRowId,
      name: '出張査定',
      status: 'published',
      triggerKeyword: '出張査定',
      schema: sampleSchema as unknown as Record<string, unknown>,
    })
    .returning({ id: forms.id });
  formId2 = f2!.id;
}

async function cleanup() {
  // cascade により lineChannels, lineUsers, forms, sessions, submissions も消える
  await db.delete(tenants).where(eq(tenants.id, tenantId));
}

describe('forms engine', () => {
  beforeEach(async () => {
    await seed();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  it('findFormByTrigger returns a form on trigger keyword match', async () => {
    const form = await findFormByTrigger(channelRowId, '査定');
    expect(form?.id).toBe(formId);
  });

  it('findFormByTrigger returns null for non-matching text', async () => {
    const form = await findFormByTrigger(channelRowId, 'こんにちは');
    expect(form).toBeNull();
  });

  it('findFormByTrigger supports partial match', async () => {
    const form = await findFormByTrigger(channelRowId, '査定をお願いします');
    expect(form?.id).toBe(formId);
  });

  it('findFormByTrigger prioritizes longer matching keyword', async () => {
    const form = await findFormByTrigger(
      channelRowId,
      '出張査定をお願いします',
    );
    expect(form?.id).toBe(formId2);
  });

  it('findFormByTrigger prefers newer form when keyword lengths are tied', async () => {
    // 既存の formId と同じ '査定' を triggerKeyword に持つ別フォームを後から追加し、
    // createdAt 降順の第2ソートキーで「新しい方」が優先されることを検証する。
    const [newer] = await db
      .insert(forms)
      .values({
        tenantId,
        lineChannelId: channelRowId,
        name: '査定 (新)',
        status: 'published',
        triggerKeyword: '査定',
        schema: sampleSchema as unknown as Record<string, unknown>,
      })
      .returning({ id: forms.id });

    const form = await findFormByTrigger(channelRowId, '査定をお願いします');
    expect(form?.id).toBe(newer!.id);
  });

  it('startSession creates a session and returns the first step as Quick Reply', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    const outcome = await startSession(lineUser!, form!);

    expect(outcome.completed).toBe(false);
    expect(outcome.replyMessages).toHaveLength(1);
    const msg = outcome.replyMessages[0];
    expect(msg!.text).toBe('カテゴリを選んでください');
    expect(msg!.quickReply?.items).toHaveLength(2);

    const active = await findActiveSession(lineUserRowId);
    expect(active?.session.currentStep).toBe('category');
    expect(active?.session.status).toBe('in_progress');
  });

  it('advanceSession moves from choice -> text -> end and writes submission', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    await startSession(lineUser!, form!);

    // 1. choice 回答 (postback)
    let active = await findActiveSession(lineUserRowId);
    expect(active).not.toBeNull();
    const r1 = await advanceSession(lineUser!, form!, active!.session, {
      kind: 'postback',
      postbackData: encodePostbackData('category', 'watch'),
    });
    expect(r1.completed).toBe(false);
    expect(r1.replyMessages[0]!.text).toBe('ブランド名を教えてください');

    // 2. text 回答
    active = await findActiveSession(lineUserRowId);
    const r2 = await advanceSession(lineUser!, form!, active!.session, {
      kind: 'text',
      text: 'ロレックス',
    });
    expect(r2.completed).toBe(true);
    expect(r2.replyMessages[0]!.text).toBe('ありがとうございました');

    // submission が作られている
    const subs = await db
      .select()
      .from(submissions)
      .where(eq(submissions.formId, formId));
    expect(subs).toHaveLength(1);
    expect(subs[0]!.answers).toEqual({
      category: 'watch',
      brand: 'ロレックス',
    });

    // session は completed に
    const [session] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUserRowId));
    expect(session!.status).toBe('completed');
  });

  it('advanceSession accepts typed text that matches a choice label', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    await startSession(lineUser!, form!);
    const active = await findActiveSession(lineUserRowId);

    const r = await advanceSession(lineUser!, form!, active!.session, {
      kind: 'text',
      text: '時計', // 選択肢のlabelに一致
    });
    expect(r.completed).toBe(false);
    expect(r.replyMessages[0]!.text).toBe('ブランド名を教えてください');

    const updated = await findActiveSession(lineUserRowId);
    expect(updated?.session.answers).toEqual({ category: 'watch' });
  });

  it('advanceSession accepts a sentence that contains a choice label', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    await startSession(lineUser!, form!);
    const active = await findActiveSession(lineUserRowId);

    const r = await advanceSession(lineUser!, form!, active!.session, {
      kind: 'text',
      text: '時計をお願いします',
    });
    expect(r.completed).toBe(false);
    expect(r.replyMessages[0]!.text).toBe('ブランド名を教えてください');

    const updated = await findActiveSession(lineUserRowId);
    expect(updated?.session.answers).toEqual({ category: 'watch' });
  });

  it('advanceSession re-sends the same choice prompt if user typed unmatched text', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    await startSession(lineUser!, form!);
    const active = await findActiveSession(lineUserRowId);

    const r = await advanceSession(lineUser!, form!, active!.session, {
      kind: 'text',
      text: '自由文', // 選択肢に一致しない
    });
    expect(r.completed).toBe(false);
    expect(r.replyMessages[0]!.text).toBe('カテゴリを選んでください');
  });
  it('advanceSession writes one submission when two inputs to the last step run concurrently', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    await startSession(lineUser!, form!);
    let active = await findActiveSession(lineUserRowId);
    await advanceSession(lineUser!, form!, active!.session, {
      kind: 'postback',
      postbackData: encodePostbackData('category', 'watch'),
    });

    // 2 つの Webhook リクエストが、どちらも最後のステップのセッションを読んだ状態
    active = await findActiveSession(lineUserRowId);
    const [a, b] = await Promise.all([
      advanceSession(lineUser!, form!, active!.session, {
        kind: 'text',
        text: 'ロレックス',
      }),
      advanceSession(lineUser!, form!, active!.session, {
        kind: 'text',
        text: 'オメガ',
      }),
    ]);

    const subs = await db
      .select()
      .from(submissions)
      .where(eq(submissions.formId, formId));
    expect(subs).toHaveLength(1);

    // 確定できた側だけがお礼を返し、もう一方は返信しない
    const outcomes = [a, b];
    expect(outcomes.filter((o) => o.completed)).toHaveLength(1);
    const winner = outcomes.find((o) => o.completed)!;
    const loser = outcomes.find((o) => !o.completed)!;
    expect(winner.replyMessages[0]!.text).toBe('ありがとうございました');
    expect(loser.replyMessages).toEqual([]);
    expect(subs[0]!.answers).toEqual({
      category: 'watch',
      brand: winner === a ? 'ロレックス' : 'オメガ',
    });
  });

  it('advanceSession keeps only one answer when two inputs to a middle step run concurrently', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    await startSession(lineUser!, form!);

    const active = await findActiveSession(lineUserRowId);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const [a, b] = await Promise.all([
      advanceSession(lineUser!, form!, active!.session, {
        kind: 'postback',
        postbackData: encodePostbackData('category', 'watch'),
      }),
      advanceSession(lineUser!, form!, active!.session, {
        kind: 'postback',
        postbackData: encodePostbackData('category', 'bag'),
      }),
    ]);

    // 進めた側だけが次の質問を返し、もう一方は返信しない
    const outcomes = [a, b];
    const advanced = outcomes.filter((o) => o.replyMessages.length > 0);
    expect(advanced).toHaveLength(1);
    expect(advanced[0]!.replyMessages[0]!.text).toBe(
      'ブランド名を教えてください',
    );

    const updated = await findActiveSession(lineUserRowId);
    expect(updated?.session.currentStep).toBe('brand');
    expect(updated?.session.answers).toEqual({
      category: a.replyMessages.length > 0 ? 'watch' : 'bag',
    });

    // 進めなかった側の入力をログに残す
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      '[forms] skipped input superseded by a concurrent input',
      { lineUserId: lineUserRowId, formId, expectedStep: 'category' },
    );
  });

  it('advanceSession does nothing when the session was already completed', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    await startSession(lineUser!, form!);
    let active = await findActiveSession(lineUserRowId);
    await advanceSession(lineUser!, form!, active!.session, {
      kind: 'postback',
      postbackData: encodePostbackData('category', 'watch'),
    });
    active = await findActiveSession(lineUserRowId);
    const stale = active!.session;

    await advanceSession(lineUser!, form!, stale, {
      kind: 'text',
      text: 'ロレックス',
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const r = await advanceSession(lineUser!, form!, stale, {
      kind: 'text',
      text: 'オメガ',
    });

    expect(r).toEqual({ replyMessages: [], completed: false });
    const subs = await db
      .select()
      .from(submissions)
      .where(eq(submissions.formId, formId));
    expect(subs).toHaveLength(1);
    expect(subs[0]!.answers).toEqual({
      category: 'watch',
      brand: 'ロレックス',
    });
    expect(info).toHaveBeenCalledWith(
      '[forms] skipped input superseded by a concurrent input',
      { lineUserId: lineUserRowId, formId, expectedStep: 'brand' },
    );
  });
});
