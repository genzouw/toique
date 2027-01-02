import { and, eq, gt, isNotNull, ne, sql, desc } from 'drizzle-orm';
import db from '../../db.js';
import {
  forms,
  lineSessions,
  submissions,
  lineUsers as lineUsersTable,
  tenants,
} from '../../schema.js';
import { checkQuota } from '../quota.js';
import { isDogfoodingTenant } from '../dogfooding.js';
import { logger } from '../logger.js';
import type { LineMessage } from '../line/client.js';
import { buildStepMessages, parsePostbackData } from './messages.js';
import { type FormStep, getStep, parseFormSchema } from './types.js';

type Form = typeof forms.$inferSelect;
type Session = typeof lineSessions.$inferSelect;
type LineUser = typeof lineUsersTable.$inferSelect;

// セッションの保持時間。startSession を呼んだとき（入力中のセッションの質問を送り直す場合を含む）と、
// 回答でステップが進むたびに、期限をこの時間だけ先へ延ばす。
// 期限を過ぎたセッションは findActiveSession が返さない。
const SESSION_TTL_HOURS = 72;

const FORM_CHANGED_MESSAGE =
  'フォームの内容が変更されたため、入力を中断しました。お手数ですが、もう一度最初からお試しください。';

function sessionExpiresAt(now: Date): Date {
  return new Date(now.getTime() + SESSION_TTL_HOURS * 60 * 60 * 1000);
}

export type AdvanceInput =
  // messageId は、送信が取り消されたときに回答を引くために、自由入力の回答と一緒に保存する
  | { kind: 'text'; text: string; messageId: string }
  | { kind: 'postback'; postbackData: string };

export type EngineOutcome = {
  replyMessages: LineMessage[];
  completed: boolean;
};

// 並行した別の入力がセッションを先に進めた・閉じたため、この入力では何もしなかったことを表す。
// 返信も、先に処理した側が送るので、ここでは送らない。
// 返信が無いことを後から追えるよう、捨てた入力をログに残す
function superseded(
  lineUser: LineUser,
  form: Form,
  expectedStep: string,
): EngineOutcome {
  logger.info('[forms] skipped input superseded by a concurrent input', {
    lineUserId: lineUser.id,
    formId: form.id,
    expectedStep,
  });
  return { replyMessages: [], completed: false };
}

/**
 * 指定したフォームのセッションを始め、最初の step のメッセージを返す。
 * 同じフォームの有効な入力中のセッションがあれば始め直さず、現在の step のメッセージを返す。
 */
export async function startSession(
  lineUser: LineUser,
  form: Form,
  now: Date = new Date(),
): Promise<EngineOutcome> {
  const schema = parseFormSchema(form.schema);
  const firstStep = getStep(schema, schema.startStep);
  if (!firstStep) {
    throw new Error(`Form ${form.id} has no startStep "${schema.startStep}"`);
  }

  const expiresAt = sessionExpiresAt(now);

  // 有効な入力中のセッションは、ステップと回答を残す。遅れて処理されたトリガーや、入力中の行が残るフォームへの
  // 切り替えで回答を消さないため。期限切れの行は findActiveSession が返さないので、始め直さないと再開できない
  const resumable = and(
    eq(lineSessions.status, 'in_progress'),
    gt(lineSessions.expiresAt, now),
  );

  // 判定と書き込みを 1 文にまとめ、間に別の入力が割り込めないようにする
  const [session] = await db
    .insert(lineSessions)
    .values({
      lineUserId: lineUser.id,
      formId: form.id,
      currentStep: schema.startStep,
      answers: {},
      answerMessageIds: {},
      status: 'in_progress',
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [lineSessions.lineUserId, lineSessions.formId],
      set: {
        currentStep: sql`case when ${resumable} then ${lineSessions.currentStep} else ${schema.startStep} end`,
        answers: sql`case when ${resumable} then ${lineSessions.answers} else '{}'::jsonb end`,
        answerMessageIds: sql`case when ${resumable} then ${lineSessions.answerMessageIds} else '{}'::jsonb end`,
        startedAt: sql`case when ${resumable} then ${lineSessions.startedAt} else now() end`,
        status: 'in_progress',
        updatedAt: sql`now()`,
        expiresAt,
      },
    })
    .returning();
  if (!session) throw new Error('line session upsert returned no row');

  const step = getStep(schema, session.currentStep);
  if (step?.type === 'end' && session.currentStep === schema.startStep) {
    // startStep が end のケースは異例だが、完了として扱う。残した行のステップが startStep で、
    // スキーマの差し替えで end になった場合もここに入り、残した回答は使わず空の回答で登録する
    return finalize(lineUser, form, session.currentStep, null, step);
  }
  // 残したステップが、スキーマの差し替えで消えた・end になった（startStep が end になった場合は上で完了にする）
  if (!step || step.type === 'end') {
    return abandonForChangedForm(lineUser, form, session);
  }

  return {
    replyMessages: buildStepMessages(session.currentStep, step),
    completed: false,
  };
}

type ChoiceStep = Extract<FormStep, { type: 'choice' }>;
type Choice = ChoiceStep['choices'][number];

// 1000年先のアプローチ: ユーザーの自然なテキスト入力を意図として解釈し、選択肢とマッチングする
function matchTextChoice(
  choices: ChoiceStep['choices'],
  text: string,
): Choice | undefined {
  const normalizedInput = text.trim().toLowerCase();

  // まず完全一致を優先して判定
  const exact = choices.find(
    (c) =>
      c.label.toLowerCase() === normalizedInput ||
      c.value.toLowerCase() === normalizedInput,
  );
  if (exact) return exact;

  // 完全一致しない場合のみ部分一致を判定（長い選択肢優先・2文字未満はスキップ）
  const includes = (keyword: string) =>
    keyword.length >= 2 && normalizedInput.includes(keyword.toLowerCase());
  return [...choices]
    .sort((a, b) => b.label.length - a.label.length)
    .find((c) => includes(c.label) || includes(c.value));
}

function matchChoice(
  step: ChoiceStep,
  stepId: string,
  input: AdvanceInput,
): Choice | undefined {
  if (input.kind === 'postback') {
    const parsed = parsePostbackData(input.postbackData);
    if (parsed?.stepId !== stepId) return undefined;
    return step.choices.find((c) => c.value === parsed.value);
  }
  return input.text ? matchTextChoice(step.choices, input.text) : undefined;
}

type Answer = {
  field: string;
  value: string;
  // 自由入力なら、その回答を送った LINE の message.id。選択肢の回答は null
  messageId: string | null;
};

/**
 * 入力を現在の step への回答として解釈する。解釈できなければ undefined を返す。
 */
function resolveAnswer(
  step: Exclude<FormStep, { type: 'end' }>,
  stepId: string,
  input: AdvanceInput,
): { answer: Answer; next: string } | undefined {
  if (step.type === 'choice') {
    const choice = matchChoice(step, stepId, input);
    return (
      choice && {
        answer: { field: step.field, value: choice.value, messageId: null },
        next: choice.next,
      }
    );
  }

  if (input.kind !== 'text') return undefined;
  const value = input.text.trim();
  if (!value) return undefined;
  return {
    answer: { field: step.field, value, messageId: input.messageId },
    next: step.next,
  };
}

/**
 * line_sessions の回答に 1 件を書き足す更新。
 * 読んだ時点の answers を丸ごと書き戻すと、その間に送信の取り消しで消した回答が元に戻るため、行の今の値に書き足す。
 * 同じ項目を選択肢で答え直したときは message.id の対応を外す。残すと、前の自由入力の取り消しで選択肢の回答が消える。
 */
function appendAnswer({ field, value, messageId }: Answer) {
  return {
    answers: sql`${lineSessions.answers} || ${JSON.stringify({ [field]: value })}::jsonb`,
    answerMessageIds:
      messageId === null
        ? sql`${lineSessions.answerMessageIds} - ${field}::text`
        : sql`${lineSessions.answerMessageIds} || ${JSON.stringify({ [field]: messageId })}::jsonb`,
  };
}

/**
 * アクティブセッションのユーザー入力を解釈して次の step に進める。
 */
export async function advanceSession(
  lineUser: LineUser,
  form: Form,
  session: Session,
  input: AdvanceInput,
  now: Date = new Date(),
): Promise<EngineOutcome> {
  const schema = parseFormSchema(form.schema);
  const currentStep = getStep(schema, session.currentStep);
  if (!currentStep) {
    // 入力中にスキーマが差し替えられ、現在のステップが消えた
    return abandonForChangedForm(lineUser, form, session);
  }
  if (currentStep.type === 'end') {
    // end ステップでの入力は何もしない
    return { replyMessages: [], completed: true };
  }

  const resolved = resolveAnswer(currentStep, session.currentStep, input);
  if (!resolved) {
    // 意図が解決できない場合のみ同じ質問を再送
    return {
      replyMessages: buildStepMessages(session.currentStep, currentStep),
      completed: false,
    };
  }

  const { answer, next: nextStepId } = resolved;

  // 行き先の無い next は API の検証で弾くが、検証を足す前に保存されたフォームには残り得る
  const nextStep = nextStepId ? getStep(schema, nextStepId) : null;
  if (!nextStepId || !nextStep) {
    return abandonForChangedForm(lineUser, form, session);
  }

  if (nextStep.type === 'end') {
    return finalize(lineUser, form, session.currentStep, answer, nextStep);
  }

  // 同じセッションへの入力が並行して届いたときは、読んだ時点のステップのまま残っている場合だけ進める。
  // 先に進めた側のコミットを待ってから WHERE が評価し直されるため、後から来た側は 0 行になる。
  const advanced = await db
    .update(lineSessions)
    .set({
      currentStep: nextStepId,
      ...appendAnswer(answer),
      updatedAt: sql`now()`,
      expiresAt: sessionExpiresAt(now),
    })
    .where(
      and(
        eq(lineSessions.id, session.id),
        eq(lineSessions.status, 'in_progress'),
        eq(lineSessions.currentStep, session.currentStep),
      ),
    )
    .returning({ id: lineSessions.id });
  if (advanced.length === 0) {
    return superseded(lineUser, form, session.currentStep);
  }

  return {
    replyMessages: buildStepMessages(nextStepId, nextStep),
    completed: false,
  };
}

/**
 * セッションの (lineUserId, formId) が in_progress のまま expectedStep に留まっている場合に限り一致する条件。
 * 並行した入力のうち 1 つだけがセッションを確定できるようにする。
 */
function sessionAtStep(lineUser: LineUser, form: Form, expectedStep: string) {
  return and(
    eq(lineSessions.lineUserId, lineUser.id),
    eq(lineSessions.formId, form.id),
    eq(lineSessions.status, 'in_progress'),
    eq(lineSessions.currentStep, expectedStep),
  );
}

/**
 * 続けられないセッションを abandoned にし、ユーザーに中断を伝える。
 * in_progress のまま残すと、以後のメッセージのたびに同じ箇所で止まり続ける。
 * 読んだ時点のステップのまま in_progress で残っている場合だけ更新する。並行した別の入力が先に確定・中断・前進
 * させていれば 0 行になり、completed を abandoned で上書きせず、中断の文言も返さない。
 */
async function abandonForChangedForm(
  lineUser: LineUser,
  form: Form,
  session: Session,
): Promise<EngineOutcome> {
  const abandoned = await db
    .update(lineSessions)
    .set({ status: 'abandoned', updatedAt: sql`now()` })
    .where(
      and(
        eq(lineSessions.id, session.id),
        eq(lineSessions.status, 'in_progress'),
        eq(lineSessions.currentStep, session.currentStep),
      ),
    )
    .returning({ id: lineSessions.id });
  if (abandoned.length === 0) {
    return superseded(lineUser, form, session.currentStep);
  }
  return {
    replyMessages: [{ type: 'text', text: FORM_CHANGED_MESSAGE }],
    completed: false,
  };
}

/**
 * 最後の回答を書き足してセッションを completed にし、回答を登録する。
 * lastAnswer が null なら、セッションに残っている回答を使わず、空の回答で登録する。
 */
async function finalize(
  lineUser: LineUser,
  form: Form,
  expectedStep: string,
  lastAnswer: Answer | null,
  endStep: Extract<FormStep, { type: 'end' }>,
): Promise<EngineOutcome> {
  const completed = {
    status: 'completed' as const,
    ...(lastAnswer
      ? appendAnswer(lastAnswer)
      : { answers: {}, answerMessageIds: {} }),
    updatedAt: sql`now()`,
  };

  // サブミッション数クォータチェック (fail-open: エラー時は許可)
  // トランザクションの外で済ませ、トランザクション中に別のプール接続を取らないようにする
  let quotaExceeded = false;
  try {
    const [tenant] = await db
      .select({ plan: tenants.plan })
      .from(tenants)
      .where(eq(tenants.id, form.tenantId))
      .limit(1);
    if (tenant) {
      const unlimited = await isDogfoodingTenant(form.tenantId);
      const quota = await checkQuota(
        form.tenantId,
        tenant.plan,
        'submissionsPerMonth',
        { unlimited },
      );
      quotaExceeded = !quota.allowed;
    }
  } catch {
    // クォータチェック失敗時は受付を継続
  }

  if (quotaExceeded) {
    const closed = await db
      .update(lineSessions)
      .set(completed)
      .where(sessionAtStep(lineUser, form, expectedStep))
      .returning({ id: lineSessions.id });
    if (closed.length === 0) return superseded(lineUser, form, expectedStep);
    return {
      replyMessages: [
        {
          type: 'text',
          text: '申し訳ございません。現在、回答の受付上限に達しております。しばらく経ってから再度お試しください。',
        },
      ],
      completed: true,
    };
  }

  // セッションを completed にできた入力だけが回答を登録する。
  // 同じトランザクションにまとめ、片方だけが残る状態を作らない。
  const finalized = await db.transaction(async (tx) => {
    const [closed] = await tx
      .update(lineSessions)
      .set(completed)
      .where(sessionAtStep(lineUser, form, expectedStep))
      .returning({
        answers: lineSessions.answers,
        answerMessageIds: lineSessions.answerMessageIds,
      });
    if (!closed) return false;

    await tx.insert(submissions).values({
      tenantId: form.tenantId,
      formId: form.id,
      lineUserId: lineUser.id,
      answers: closed.answers,
      answerMessageIds: closed.answerMessageIds,
      status: 'new',
    });
    return true;
  });
  if (!finalized) return superseded(lineUser, form, expectedStep);

  return {
    replyMessages: [{ type: 'text', text: endStep.thanks }],
    completed: true,
  };
}

/**
 * LINEユーザーの入力中のセッション + 紐付く form を取得。無ければ null。
 * 期限切れのセッションと、公開中でないフォームのセッションは返さない。
 */
export async function findActiveSession(
  lineUserRowId: string,
  now: Date = new Date(),
): Promise<{
  session: Session;
  form: Form;
} | null> {
  // 期限切れやフォームの非公開で外れた in_progress は残るため、複数並んだときは最後に動いたものを選ぶ
  const rows = await db
    .select({ session: lineSessions, form: forms })
    .from(lineSessions)
    .innerJoin(forms, eq(forms.id, lineSessions.formId))
    .where(
      and(
        eq(lineSessions.lineUserId, lineUserRowId),
        eq(lineSessions.status, 'in_progress'),
        gt(lineSessions.expiresAt, now),
        eq(forms.status, 'published'),
      ),
    )
    .orderBy(desc(lineSessions.updatedAt), desc(lineSessions.id))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * チャネル内で trigger_keyword が入力テキストに一致する published な form を検索。
 */
export async function findFormByTrigger(
  lineChannelId: string,
  text: string,
): Promise<Form | null> {
  if (!text) return null;
  const normalized = text.trim();
  const rows = await db
    .select()
    .from(forms)
    .where(
      and(
        eq(forms.lineChannelId, lineChannelId),
        eq(forms.status, 'published'),
        isNotNull(forms.triggerKeyword),
        ne(forms.triggerKeyword, ''),
        sql`strpos(${normalized}, ${forms.triggerKeyword}) > 0`,
      ),
    )
    .orderBy(desc(sql`length(${forms.triggerKeyword})`), desc(forms.createdAt))
    .limit(1);
  return rows[0] ?? null;
}
