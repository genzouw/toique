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

export type AdvanceInput = {
  kind: 'text' | 'postback';
  text?: string;
  postbackData?: string;
};

export type EngineOutcome = {
  replyMessages: LineMessage[];
  completed: boolean;
};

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
      status: 'in_progress',
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [lineSessions.lineUserId, lineSessions.formId],
      set: {
        currentStep: sql`case when ${resumable} then ${lineSessions.currentStep} else ${schema.startStep} end`,
        answers: sql`case when ${resumable} then ${lineSessions.answers} else '{}'::jsonb end`,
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
    return finalize(lineUser, form, {}, step);
  }
  // 残したステップが、スキーマの差し替えで消えた・end になった（startStep が end になった場合は上で完了にする）
  if (!step || step.type === 'end') {
    return abandonForChangedForm(session);
  }

  return {
    replyMessages: buildStepMessages(session.currentStep, step),
    completed: false,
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
    return abandonForChangedForm(session);
  }

  const answers = { ...(session.answers as Record<string, unknown>) };
  let nextStepId: string | null | undefined;

  if (currentStep.type === 'choice') {
    let choice: { value: string; next: string } | undefined;

    if (input.kind === 'postback' && input.postbackData) {
      const parsed = parsePostbackData(input.postbackData);
      if (parsed && parsed.stepId === session.currentStep) {
        choice = currentStep.choices.find((c) => c.value === parsed.value);
      }
    } else if (input.kind === 'text' && input.text) {
      // 1000年先のアプローチ: ユーザーの自然なテキスト入力を意図として解釈し、選択肢とマッチングする
      const normalizedInput = input.text.trim().toLowerCase();

      // まず完全一致を優先して判定
      choice = currentStep.choices.find(
        (c) =>
          c.label.toLowerCase() === normalizedInput ||
          c.value.toLowerCase() === normalizedInput,
      );

      // 完全一致しない場合のみ部分一致を判定（長い選択肢優先・2文字未満はスキップ）
      if (!choice) {
        const sortedChoices = [...currentStep.choices].sort(
          (a, b) => b.label.length - a.label.length,
        );
        choice = sortedChoices.find(
          (c) =>
            (c.label.length >= 2 &&
              normalizedInput.includes(c.label.toLowerCase())) ||
            (c.value.length >= 2 &&
              normalizedInput.includes(c.value.toLowerCase())),
        );
      }
    }

    if (!choice) {
      // 意図が解決できない場合のみ同じ質問を再送
      return {
        replyMessages: buildStepMessages(session.currentStep, currentStep),
        completed: false,
      };
    }

    answers[currentStep.field] = choice.value;
    nextStepId = choice.next;
  } else if (currentStep.type === 'text') {
    if (
      input.kind !== 'text' ||
      !input.text ||
      input.text.trim().length === 0
    ) {
      return {
        replyMessages: buildStepMessages(session.currentStep, currentStep),
        completed: false,
      };
    }
    answers[currentStep.field] = input.text.trim();
    nextStepId = currentStep.next;
  } else {
    // end ステップでの入力は何もしない
    return { replyMessages: [], completed: true };
  }

  // 行き先の無い next は API の検証で弾くが、検証を足す前に保存されたフォームには残り得る
  const nextStep = nextStepId ? getStep(schema, nextStepId) : null;
  if (!nextStepId || !nextStep) {
    return abandonForChangedForm(session);
  }

  if (nextStep.type === 'end') {
    return finalize(lineUser, form, answers, nextStep);
  }

  await db
    .update(lineSessions)
    .set({
      currentStep: nextStepId,
      answers,
      updatedAt: sql`now()`,
      expiresAt: sessionExpiresAt(now),
    })
    .where(eq(lineSessions.id, session.id));

  return {
    replyMessages: buildStepMessages(nextStepId, nextStep),
    completed: false,
  };
}

/**
 * 続けられないセッションを abandoned にし、ユーザーに中断を伝える。
 * in_progress のまま残すと、以後のメッセージのたびに同じ箇所で止まり続ける。
 */
async function abandonForChangedForm(session: Session): Promise<EngineOutcome> {
  await db
    .update(lineSessions)
    .set({ status: 'abandoned', updatedAt: sql`now()` })
    .where(eq(lineSessions.id, session.id));
  return {
    replyMessages: [{ type: 'text', text: FORM_CHANGED_MESSAGE }],
    completed: false,
  };
}

async function finalize(
  lineUser: LineUser,
  form: Form,
  answers: Record<string, unknown>,
  endStep: Extract<FormStep, { type: 'end' }>,
): Promise<EngineOutcome> {
  // サブミッション数クォータチェック (fail-open: エラー時は許可)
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
      if (!quota.allowed) {
        await db
          .update(lineSessions)
          .set({ status: 'completed', answers, updatedAt: sql`now()` })
          .where(
            and(
              eq(lineSessions.lineUserId, lineUser.id),
              eq(lineSessions.formId, form.id),
            ),
          );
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
    }
  } catch {
    // クォータチェック失敗時は受付を継続
  }

  await db.insert(submissions).values({
    tenantId: form.tenantId,
    formId: form.id,
    lineUserId: lineUser.id,
    answers,
    status: 'new',
  });

  await db
    .update(lineSessions)
    .set({
      status: 'completed',
      answers,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(lineSessions.lineUserId, lineUser.id),
        eq(lineSessions.formId, form.id),
      ),
    );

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
