/**
 * 業種別ページに載せるフォームテンプレート例を組み立てる。
 * 管理画面の「JSON」タブに貼り付けて保存できる形式 (backend/src/lib/forms/types.ts の
 * FormSchemaDef) にする。質問は並び順に進む。
 */

export interface TemplateQuestion {
  /** ステップ ID と回答の項目名に使う */
  field: string;
  prompt: string;
  /** 指定すると選択肢の質問になる。省くと自由入力 */
  choices?: string[];
}

const END_STEP_ID = '完了';

export function buildTemplateExample(
  questions: [TemplateQuestion, ...TemplateQuestion[]],
  thanks: string,
): string {
  const steps: Record<string, unknown> = {};
  for (const [i, { field, prompt, choices }] of questions.entries()) {
    const next = questions[i + 1]?.field ?? END_STEP_ID;
    steps[field] = choices
      ? {
          type: 'choice',
          prompt,
          field,
          choices: choices.map((label) => ({ label, value: label, next })),
        }
      : { type: 'text', prompt, field, next };
  }
  steps[END_STEP_ID] = { type: 'end', thanks };

  return JSON.stringify({ startStep: questions[0].field, steps }, null, 2);
}
