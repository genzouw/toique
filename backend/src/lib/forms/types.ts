import { z } from 'zod';
import { encodePostbackData } from './messages.js';

// Form schema definition used in forms.schema (JSONB)

export const ChoiceStepSchema = z.object({
  type: z.literal('choice'),
  prompt: z.string(),
  field: z.string(),
  choices: z
    .array(
      z.object({
        label: z.string().max(20, 'Label must be 20 characters or less'),
        value: z.string(),
        next: z.string(),
      }),
    )
    .max(13, 'LINE quick replies support a maximum of 13 choices'),
});

export type ChoiceStep = z.infer<typeof ChoiceStepSchema>;

export const TextStepSchema = z.object({
  type: z.literal('text'),
  prompt: z.string(),
  field: z.string(),
  next: z.string(),
});

export type TextStep = z.infer<typeof TextStepSchema>;

export const EndStepSchema = z.object({
  type: z.literal('end'),
  thanks: z.string(),
});

export type EndStep = z.infer<typeof EndStepSchema>;

export const FormStepSchema = z.discriminatedUnion('type', [
  ChoiceStepSchema,
  TextStepSchema,
  EndStepSchema,
]);

export type FormStep = z.infer<typeof FormStepSchema>;

export const FormSchemaDef = z
  .object({
    startStep: z.string(),
    steps: z.record(z.string(), FormStepSchema),
  })
  .refine((data) => data.startStep in data.steps, {
    message: 'startStep must exist in steps',
    path: ['startStep'],
  });

export type FormSchema = z.infer<typeof FormSchemaDef>;

// LINE Messaging API の上限。文字数は JavaScript の length (UTF-16 のコード単位) で数える。
// https://developers.line.biz/en/reference/messaging-api/#text-message
const LINE_TEXT_MAX = 5000;
// https://developers.line.biz/en/reference/messaging-api/#postback-action
const LINE_POSTBACK_DATA_MAX = 300;

// 対にならないサロゲート。encodeURIComponent が URIError を投げるため、postback の data にする前に弾く
const LONE_SURROGATE = /\p{Surrogate}/u;

type AddLineIssue = (path: (string | number)[], message: string) => void;

function checkChoiceLimits(
  stepId: string,
  choices: ChoiceStep['choices'],
  add: AddLineIssue,
): void {
  if (choices.length === 0) add(['choices'], '選択肢を追加してください');
  for (const [i, choice] of choices.entries()) {
    if (choice.label.trim() === '') {
      add(['choices', i, 'label'], '選択肢の文言を入力してください');
    }
    if (LONE_SURROGATE.test(stepId) || LONE_SURROGATE.test(choice.value)) {
      add(
        ['choices', i, 'value'],
        'ステップ名か選択肢の値に、使えない文字が含まれています',
      );
      continue;
    }
    const { length } = encodePostbackData(stepId, choice.value);
    if (length > LINE_POSTBACK_DATA_MAX) {
      add(
        ['choices', i, 'value'],
        `ステップ名と選択肢の値が長すぎます (変換後 ${length} 文字 / 上限 ${LINE_POSTBACK_DATA_MAX} 文字)。どちらかを短くしてください`,
      );
    }
  }
}

/** ステップから組み立てる LINE のメッセージが、空の文言や上限の超過にならないかを確かめる */
function checkLineLimits(
  stepId: string,
  step: FormStep,
  ctx: z.RefinementCtx,
): void {
  const add: AddLineIssue = (path, message) =>
    ctx.addIssue({ code: 'custom', message, path: ['steps', stepId, ...path] });

  const [key, text] =
    step.type === 'end' ? ['thanks', step.thanks] : ['prompt', step.prompt];
  if (text.trim() === '') add([key], '文言を入力してください');
  if (text.length > LINE_TEXT_MAX) {
    add([key], `${LINE_TEXT_MAX} 文字以内にしてください`);
  }
  if (step.type === 'choice') checkChoiceLimits(stepId, step.choices, add);
}

// API から保存するスキーマの検証。startStep とすべての next の行き先が、steps 自身のキーにあることと、
// 各ステップのメッセージが LINE の上限に収まることを確かめる。
// 保存済みのスキーマを読む parseFormSchema には掛けない。行き先の欠けたフォームや上限を超えたフォームが既に保存されていても、
// CSV エクスポートは読めるままにする。エンジンは、next の行き先が無いセッションは中断するが、上限は検査せずに返信を組み立てる。
export const FormSchemaInput = FormSchemaDef.superRefine((data, ctx) => {
  // FormSchemaDef の refine は in で判定するため、'constructor' などの継承したプロパティ名を通してしまう。
  // in で落ちる値は FormSchemaDef の refine が報告済みなので、in を通る継承プロパティ名だけを足す
  if (
    data.startStep in data.steps &&
    !Object.hasOwn(data.steps, data.startStep)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'startStep must exist in steps',
      path: ['startStep'],
    });
  }
  for (const [stepId, step] of Object.entries(data.steps)) {
    if (step.type === 'text' && !Object.hasOwn(data.steps, step.next)) {
      ctx.addIssue({
        code: 'custom',
        message: `next "${step.next}" must exist in steps`,
        path: ['steps', stepId, 'next'],
      });
    } else if (step.type === 'choice') {
      for (const [i, choice] of step.choices.entries()) {
        if (!Object.hasOwn(data.steps, choice.next)) {
          ctx.addIssue({
            code: 'custom',
            message: `next "${choice.next}" must exist in steps`,
            path: ['steps', stepId, 'choices', i, 'next'],
          });
        }
      }
    }
    checkLineLimits(stepId, step, ctx);
  }
});

export function getStep(schema: FormSchema, stepId: string): FormStep | null {
  // 'constructor' などの継承したプロパティをステップとみなさない
  return Object.hasOwn(schema.steps, stepId)
    ? (schema.steps[stepId] ?? null)
    : null;
}

export function parseFormSchema(data: unknown): FormSchema {
  const result = FormSchemaDef.safeParse(data);
  if (!result.success) {
    throw new Error(
      `Invalid form schema: ${JSON.stringify(result.error.flatten())}`,
    );
  }
  return result.data;
}
