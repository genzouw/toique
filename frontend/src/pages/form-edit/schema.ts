export type FormSchema = Record<string, unknown>;
export type TabId = 'visual' | 'json';

export const DEFAULT_SCHEMA = {
  startStep: 'カテゴリ',
  steps: {
    カテゴリ: {
      type: 'choice',
      prompt: 'ご希望のカテゴリを選んでください',
      field: 'カテゴリ',
      choices: [
        { label: '時計', value: '時計', next: 'ブランド' },
        { label: 'バッグ', value: 'バッグ', next: 'ブランド' },
        {
          label: '宝石・ジュエリー',
          value: '宝石・ジュエリー',
          next: 'ブランド',
        },
        { label: 'アパレル', value: 'アパレル', next: 'ブランド' },
      ],
    },
    ブランド: {
      type: 'text',
      prompt: 'ブランド名を教えてください',
      field: 'ブランド',
      next: 'お名前',
    },
    お名前: {
      type: 'text',
      prompt: 'お名前をフルネームで教えてください',
      field: 'お名前',
      next: '完了',
    },
    完了: {
      type: 'end',
      thanks:
        'お問い合わせありがとうございました。担当者よりご連絡いたします。',
    },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON スキーマのバリデーション */
function validateSchema(schema: unknown): string | null {
  if (!isRecord(schema)) return 'スキーマはオブジェクトで指定してください';
  if (!schema.startStep || typeof schema.startStep !== 'string') {
    return 'startStep が必要です';
  }
  const { steps } = schema;
  if (!isRecord(steps)) return 'steps オブジェクトが必要です';
  // in では 'constructor' などの継承したプロパティ名も存在するとみなすため、steps 自身のキーだけを見る
  const hasStep = (stepId: unknown) =>
    typeof stepId === 'string' && Object.hasOwn(steps, stepId);
  if (!hasStep(schema.startStep)) {
    return `startStep "${schema.startStep}" が steps に存在しません`;
  }

  let hasEnd = false;
  for (const [id, step] of Object.entries(steps)) {
    if (!isRecord(step)) {
      return `ステップ "${id}" はオブジェクトで指定してください`;
    }
    if (!step.type) return `ステップ "${id}" に type がありません`;
    if (step.type === 'end') {
      hasEnd = true;
      if (!step.thanks || typeof step.thanks !== 'string') {
        return `ステップ "${id}" に thanks メッセージが必要です`;
      }
    } else if (step.type === 'text') {
      if (!step.prompt) return `ステップ "${id}" に prompt が必要です`;
      if (!step.field) return `ステップ "${id}" に field が必要です`;
      if (!step.next || !hasStep(step.next)) {
        return `ステップ "${id}" の next "${step.next}" が steps に存在しません`;
      }
    } else if (step.type === 'choice') {
      if (!step.prompt) return `ステップ "${id}" に prompt が必要です`;
      if (!step.field) return `ステップ "${id}" に field が必要です`;
      if (!Array.isArray(step.choices) || step.choices.length === 0) {
        return `ステップ "${id}" に choices が必要です`;
      }
      for (const c of step.choices as unknown[]) {
        if (!isRecord(c)) {
          return `ステップ "${id}" の選択肢はオブジェクトで指定してください`;
        }
        if (!c.label) return `ステップ "${id}" の選択肢に label が必要です`;
        if (!c.next || !hasStep(c.next)) {
          return `ステップ "${id}" の選択肢 "${c.label}" の next "${c.next}" が steps に存在しません`;
        }
      }
    } else {
      return `ステップ "${id}" の type "${step.type}" は無効です (choice / text / end)`;
    }
  }
  if (!hasEnd) return 'end タイプのステップが必要です';
  return null;
}

/** 編集した JSON をビジュアルモードへ反映できるか調べる */
export function parseEditedJson(
  text: string,
): { schema: FormSchema; error: null } | { schema: null; error: string } {
  let parsed: FormSchema;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      schema: null,
      error:
        'JSON の構文が不正です。修正してからビジュアルモードに切り替えてください。',
    };
  }
  const validationError = validateSchema(parsed);
  if (validationError) {
    return {
      schema: null,
      error: `スキーマ検証エラー: ${validationError}。修正してからビジュアルモードに切り替えてください。`,
    };
  }
  return { schema: parsed, error: null };
}

/** 保存するスキーマを、表示中のタブの内容から作る。不正なら例外を投げる */
export function buildSchema(
  tab: TabId,
  schemaJson: string,
  schemaObj: FormSchema,
): FormSchema {
  let schema: FormSchema;
  if (tab === 'json') {
    try {
      schema = JSON.parse(schemaJson);
    } catch {
      throw new Error('JSON の構文が不正です');
    }
  } else {
    schema = schemaObj;
  }

  const validationError = validateSchema(schema);
  if (validationError) {
    throw new Error(`スキーマ検証エラー: ${validationError}`);
  }
  return schema;
}
