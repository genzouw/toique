import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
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

  it('startSession は継承したプロパティ名の startStep をステップとみなさず、セッションを作らない', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    // FormSchemaDef の refine は in で判定するため、parseFormSchema はこのスキーマを通す
    const broken = {
      ...form!,
      schema: {
        startStep: 'constructor',
        steps: { complete: sampleSchema.steps.complete },
      },
    };

    await expect(startSession(lineUser!, broken)).rejects.toThrow(
      'has no startStep "constructor"',
    );
    const sessions = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUserRowId));
    expect(sessions).toHaveLength(0);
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
      messageId: 'm-1',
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
      messageId: 'm-2',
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
      messageId: 'm-3',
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
      messageId: 'm-4',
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
        messageId: 'm-5',
      }),
      advanceSession(lineUser!, form!, active!.session, {
        kind: 'text',
        text: 'オメガ',
        messageId: 'm-6',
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
      messageId: 'm-7',
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const r = await advanceSession(lineUser!, form!, stale, {
      kind: 'text',
      text: 'オメガ',
      messageId: 'm-8',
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

  describe('startSession と既存のセッション', () => {
    const now = new Date('2026-12-13T00:00:00.000Z');
    const earlier = new Date('2026-12-12T00:00:00.000Z');
    const changedMessage =
      'フォームの内容が変更されたため、入力を中断しました。お手数ですが、もう一度最初からお試しください。';

    async function insertSession(
      overrides: Partial<typeof lineSessions.$inferInsert> = {},
    ) {
      await db.insert(lineSessions).values({
        lineUserId: lineUserRowId,
        formId,
        currentStep: 'brand',
        answers: { category: 'watch' },
        answerMessageIds: { category: 'm-before' },
        status: 'in_progress',
        startedAt: earlier,
        updatedAt: earlier,
        expiresAt: new Date(now.getTime() + 1),
        ...overrides,
      });
    }

    async function start(schema: unknown = sampleSchema) {
      const [lineUser] = await db
        .select()
        .from(lineUsers)
        .where(eq(lineUsers.id, lineUserRowId));
      const [form] = await db.select().from(forms).where(eq(forms.id, formId));
      return startSession(
        lineUser!,
        { ...form!, schema: schema as Record<string, unknown> },
        now,
      );
    }

    async function storedSession(targetFormId = formId) {
      const rows = await db
        .select()
        .from(lineSessions)
        .where(eq(lineSessions.lineUserId, lineUserRowId));
      return rows.find((r) => r.formId === targetFormId)!;
    }

    it('入力中のセッションは、ステップと回答を残して現在の質問を送り直す', async () => {
      await insertSession();

      const outcome = await start();

      expect(outcome).toEqual({
        replyMessages: [{ type: 'text', text: 'ブランド名を教えてください' }],
        completed: false,
      });
      const session = await storedSession();
      expect(session.currentStep).toBe('brand');
      expect(session.answers).toEqual({ category: 'watch' });
      expect(session.answerMessageIds).toEqual({ category: 'm-before' });
      expect(session.startedAt).toEqual(earlier);
      expect(session.expiresAt.toISOString()).toBe('2026-12-16T00:00:00.000Z');
    });

    it('送り直したセッションは、後から更新された別のフォームより優先して返る', async () => {
      await insertSession();
      await insertSession({
        formId: formId2,
        updatedAt: new Date(earlier.getTime() + 1000),
      });

      await start();

      const active = await findActiveSession(lineUserRowId, now);
      expect(active?.form.id).toBe(formId);
    });

    it.each([
      ['completed', { status: 'completed' as const }],
      ['abandoned', { status: 'abandoned' as const }],
      ['expires_at がちょうど現在時刻', { expiresAt: now }],
    ])('%s のセッションは最初のステップから始め直す', async (_, overrides) => {
      await insertSession(overrides);

      const outcome = await start();

      expect(outcome.replyMessages[0]!.text).toBe('カテゴリを選んでください');
      const session = await storedSession();
      expect(session.status).toBe('in_progress');
      expect(session.currentStep).toBe('category');
      expect(session.answers).toEqual({});
      expect(session.answerMessageIds).toEqual({});
      expect(session.startedAt).not.toEqual(earlier);
      expect(session.expiresAt.toISOString()).toBe('2026-12-16T00:00:00.000Z');
    });

    it('startStep が end のフォームは、すぐに完了して回答を登録する', async () => {
      const outcome = await start({
        startStep: 'complete',
        steps: { complete: sampleSchema.steps.complete },
      });

      expect(outcome.completed).toBe(true);
      expect((await storedSession()).status).toBe('completed');
      const subs = await db
        .select()
        .from(submissions)
        .where(eq(submissions.formId, formId));
      expect(subs).toHaveLength(1);
    });

    it.each([
      ['消えて', {}],
      ['end に変わって', { brand: { type: 'end', thanks: '完了' } }],
    ])(
      '残したステップがスキーマから%sいれば、回答を登録せず abandoned にする',
      async (_, brand) => {
        await insertSession();

        const outcome = await start({
          startStep: 'category',
          steps: {
            category: sampleSchema.steps.category,
            complete: sampleSchema.steps.complete,
            ...brand,
          },
        });

        expect(outcome.replyMessages).toEqual([
          { type: 'text', text: changedMessage },
        ]);
        expect((await storedSession()).status).toBe('abandoned');
        const subs = await db
          .select()
          .from(submissions)
          .where(eq(submissions.formId, formId));
        expect(subs).toHaveLength(0);
      },
    );
  });

  describe('findActiveSession の対象', () => {
    const now = new Date('2026-12-13T00:00:00.000Z');

    async function insertSession(
      targetFormId: string,
      expiresAt: Date,
      updatedAt = now,
    ) {
      await db.insert(lineSessions).values({
        lineUserId: lineUserRowId,
        formId: targetFormId,
        currentStep: 'brand',
        answers: {},
        status: 'in_progress',
        expiresAt,
        updatedAt,
      });
    }

    it('expires_at がちょうど現在時刻のセッションは返さない', async () => {
      await insertSession(formId, now);
      expect(await findActiveSession(lineUserRowId, now)).toBeNull();
    });

    it('expires_at が現在時刻より後のセッションは返す', async () => {
      await insertSession(formId, new Date(now.getTime() + 1));
      const active = await findActiveSession(lineUserRowId, now);
      expect(active?.form.id).toBe(formId);
    });

    it.each(['draft', 'archived'] as const)(
      'フォームが %s のセッションは返さない',
      async (status) => {
        await insertSession(formId, new Date(now.getTime() + 60_000));
        await db.update(forms).set({ status }).where(eq(forms.id, formId));
        expect(await findActiveSession(lineUserRowId, now)).toBeNull();
      },
    );

    it('入力中のセッションが複数あれば、最後に更新されたものを返す', async () => {
      const expiresAt = new Date(now.getTime() + 60_000);
      await insertSession(formId2, expiresAt, new Date(now.getTime() - 2000));
      await insertSession(formId, expiresAt, new Date(now.getTime() - 1000));
      const active = await findActiveSession(lineUserRowId, now);
      expect(active?.form.id).toBe(formId);
    });
  });

  it('advanceSession はステップが進むたびに expires_at を最後の回答から 72 時間後へ延ばす', async () => {
    const [lineUser] = await db
      .select()
      .from(lineUsers)
      .where(eq(lineUsers.id, lineUserRowId));
    const [form] = await db.select().from(forms).where(eq(forms.id, formId));
    const startedAt = new Date('2026-12-13T00:00:00.000Z');
    const answeredAt = new Date('2026-12-15T12:00:00.000Z');
    await startSession(lineUser!, form!, startedAt);

    const [before] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUserRowId));
    expect(before!.expiresAt.toISOString()).toBe('2026-12-16T00:00:00.000Z');

    await advanceSession(
      lineUser!,
      form!,
      before!,
      { kind: 'text', text: '時計', messageId: 'm-expires' },
      answeredAt,
    );

    const [after] = await db
      .select()
      .from(lineSessions)
      .where(eq(lineSessions.lineUserId, lineUserRowId));
    expect(after!.currentStep).toBe('brand');
    expect(after!.expiresAt.toISOString()).toBe('2026-12-18T12:00:00.000Z');
  });

  describe('回答と message.id の対応', () => {
    // 自由入力の回答を 2 つ受け取ってから完了するスキーマ
    const twoTexts: FormSchema = {
      startStep: 'name',
      steps: {
        name: { type: 'text', prompt: '名前', field: 'name', next: 'phone' },
        phone: { type: 'text', prompt: '電話', field: 'phone', next: 'color' },
        color: {
          type: 'choice',
          prompt: '色',
          field: 'color',
          choices: [{ label: '赤色', value: 'red', next: 'complete' }],
        },
        complete: { type: 'end', thanks: '完了' },
      },
    };

    async function startWith(schema: FormSchema) {
      const [lineUser] = await db
        .select()
        .from(lineUsers)
        .where(eq(lineUsers.id, lineUserRowId));
      const [form] = await db.select().from(forms).where(eq(forms.id, formId));
      const replaced = {
        ...form!,
        schema: schema as unknown as Record<string, unknown>,
      };
      await startSession(lineUser!, replaced);
      return { lineUser: lineUser!, form: replaced };
    }

    async function storedSession() {
      const [row] = await db
        .select()
        .from(lineSessions)
        .where(eq(lineSessions.lineUserId, lineUserRowId));
      return row!;
    }

    async function storedSubmission() {
      const [row] = await db
        .select()
        .from(submissions)
        .where(eq(submissions.formId, formId));
      return row!;
    }

    it('自由入力の回答だけに message.id を記録し、完了時に submissions へ写す', async () => {
      const { lineUser, form } = await startWith(twoTexts);
      for (const [text, messageId] of [
        ['山田', 'm-name'],
        ['090', 'm-phone'],
        // 選択肢は文字で答えても、保存するのはフォーム定義の value なので記録しない
        ['赤色でお願いします', 'm-color'],
      ] as const) {
        await advanceSession(lineUser, form, await storedSession(), {
          kind: 'text',
          text,
          messageId,
        });
      }

      const answers = { name: '山田', phone: '090', color: 'red' };
      const answerMessageIds = { name: 'm-name', phone: 'm-phone' };
      expect(await storedSession()).toMatchObject({
        status: 'completed',
        answers,
        answerMessageIds,
      });
      const submission = await storedSubmission();
      expect(submission.answers).toEqual(answers);
      expect(submission.answerMessageIds).toEqual(answerMessageIds);
    });

    it('セッションを読んだ後に消された回答を、次の回答の保存で書き戻さない', async () => {
      const { lineUser, form } = await startWith(twoTexts);
      await advanceSession(lineUser, form, await storedSession(), {
        kind: 'text',
        text: '山田',
        messageId: 'm-name',
      });
      const erase = () =>
        db
          .update(lineSessions)
          .set({
            answers: sql`${lineSessions.answers} || '{"name": null}'::jsonb`,
            answerMessageIds: sql`${lineSessions.answerMessageIds} - 'name'`,
          })
          .where(eq(lineSessions.lineUserId, lineUserRowId));

      // 途中のステップ
      const staleAtPhone = await storedSession();
      await erase();
      await advanceSession(lineUser, form, staleAtPhone, {
        kind: 'text',
        text: '090',
        messageId: 'm-phone',
      });
      const afterPhone = await storedSession();
      expect(afterPhone.answers).toEqual({ name: null, phone: '090' });
      expect(afterPhone.answerMessageIds).toEqual({ phone: 'm-phone' });

      // 最後のステップ。消去の前に読んだセッションで完了させる
      await advanceSession(
        lineUser,
        form,
        { ...afterPhone, answers: { name: '山田', phone: '090' } },
        {
          kind: 'postback',
          postbackData: encodePostbackData('color', 'red'),
        },
      );
      const submission = await storedSubmission();
      expect(submission.answers).toEqual({
        name: null,
        phone: '090',
        color: 'red',
      });
      expect(submission.answerMessageIds).toEqual({ phone: 'm-phone' });
    });

    it('同じ項目を選択肢で答え直すと、前の自由入力の message.id を外す', async () => {
      const { lineUser, form } = await startWith({
        startStep: 'free',
        steps: {
          free: { type: 'text', prompt: '色', field: 'color', next: 'pick' },
          pick: {
            type: 'choice',
            prompt: '色',
            field: 'color',
            choices: [{ label: '赤', value: 'red', next: 'complete' }],
          },
          complete: { type: 'end', thanks: '完了' },
        },
      });
      await advanceSession(lineUser, form, await storedSession(), {
        kind: 'text',
        text: '赤っぽい色',
        messageId: 'm-free',
      });
      expect((await storedSession()).answerMessageIds).toEqual({
        color: 'm-free',
      });

      await advanceSession(lineUser, form, await storedSession(), {
        kind: 'postback',
        postbackData: encodePostbackData('pick', 'red'),
      });

      const submission = await storedSubmission();
      expect(submission.answers).toEqual({ color: 'red' });
      expect(submission.answerMessageIds).toEqual({});
    });
  });

  describe('スキーマが差し替えられたセッション', () => {
    async function startOnOriginalSchema() {
      const [lineUser] = await db
        .select()
        .from(lineUsers)
        .where(eq(lineUsers.id, lineUserRowId));
      const [form] = await db.select().from(forms).where(eq(forms.id, formId));
      await startSession(lineUser!, form!);
      const active = await findActiveSession(lineUserRowId);
      return { lineUser: lineUser!, form: form!, session: active!.session };
    }

    async function sessionStatus() {
      const [row] = await db
        .select({ status: lineSessions.status })
        .from(lineSessions)
        .where(eq(lineSessions.lineUserId, lineUserRowId));
      return row!.status;
    }

    const changedMessage =
      'フォームの内容が変更されたため、入力を中断しました。お手数ですが、もう一度最初からお試しください。';

    it('現在のステップが消えていれば、例外にせずセッションを abandoned にする', async () => {
      const { lineUser, form, session } = await startOnOriginalSchema();
      const changed = {
        ...form,
        schema: {
          startStep: 'brand',
          steps: {
            brand: sampleSchema.steps.brand,
            complete: sampleSchema.steps.complete,
          },
        },
      };

      const r = await advanceSession(lineUser, changed, session, {
        kind: 'text',
        text: '時計',
        messageId: 'm-9',
      });

      expect(r.replyMessages).toEqual([{ type: 'text', text: changedMessage }]);
      expect(await sessionStatus()).toBe('abandoned');
    });

    it('行き先のステップが無ければ、回答を登録せずセッションを abandoned にする', async () => {
      const { lineUser, form, session } = await startOnOriginalSchema();
      // 検証を足す前に保存された、行き先の無い next を持つスキーマ
      const changed = {
        ...form,
        schema: {
          startStep: 'category',
          steps: {
            category: sampleSchema.steps.category,
            complete: sampleSchema.steps.complete,
          },
        },
      };

      const r = await advanceSession(lineUser, changed, session, {
        kind: 'postback',
        postbackData: encodePostbackData('category', 'watch'),
      });

      expect(r.replyMessages).toEqual([{ type: 'text', text: changedMessage }]);
      expect(await sessionStatus()).toBe('abandoned');
      const subs = await db
        .select()
        .from(submissions)
        .where(eq(submissions.formId, formId));
      expect(subs).toHaveLength(0);
    });

    it('並行した入力が先にセッションを確定していれば、completed を上書きせず返信しない', async () => {
      const { lineUser, form, session } = await startOnOriginalSchema();
      await advanceSession(lineUser, form, session, {
        kind: 'postback',
        postbackData: encodePostbackData('category', 'watch'),
      });
      // 変更後の定義を読んだ入力が、まだ brand にいるセッションを読む
      const stale = (await findActiveSession(lineUserRowId))!.session;
      // その間に、変更前の定義を読んだ別の入力がセッションを確定する
      await advanceSession(lineUser, form, stale, {
        kind: 'text',
        text: 'ロレックス',
        messageId: 'm-10',
      });
      const changed = {
        ...form,
        schema: {
          startStep: 'category',
          steps: {
            category: sampleSchema.steps.category,
            complete: sampleSchema.steps.complete,
          },
        },
      };
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

      const r = await advanceSession(lineUser, changed, stale, {
        kind: 'text',
        text: 'オメガ',
        messageId: 'm-11',
      });

      expect(r).toEqual({ replyMessages: [], completed: false });
      expect(await sessionStatus()).toBe('completed');
      expect(info).toHaveBeenCalledWith(
        '[forms] skipped input superseded by a concurrent input',
        { lineUserId: lineUserRowId, formId, expectedStep: 'brand' },
      );
    });
  });
});
