import { z } from 'zod';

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

// API から保存するスキーマの検証。startStep とすべての next の行き先が、steps 自身のキーにあることを確かめる。
// 保存済みのスキーマを読む parseFormSchema には掛けない。行き先の欠けたフォームが既に保存されていても、
// CSV エクスポートは読めるままにし、エンジンはそのステップに来たセッションを中断して扱う。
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
