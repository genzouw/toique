import { Hono } from 'hono';
import { and, desc, eq } from 'drizzle-orm';
import db from '../db.js';
import { forms, submissions } from '../schema.js';
import { type FormStep, parseFormSchema } from '../lib/forms/types.js';
import { isUuid } from '../lib/validation.js';

type FormSchema = ReturnType<typeof parseFormSchema>;

function nextStepIds(step: FormStep): string[] {
  if (step.type === 'text') return step.next ? [step.next] : [];
  if (step.type !== 'choice') return [];
  return (step.choices ?? []).flatMap((ch) => (ch.next ? [ch.next] : []));
}

// end step は field 無し
function stepField(step: FormStep): string | undefined {
  return step.type === 'text' || step.type === 'choice'
    ? step.field
    : undefined;
}

// スキーマから出現順に field を抽出 (重複除去)
function collectSchemaFieldKeys(schema: FormSchema): string[] {
  const visited = new Set<string>();
  const ordered: FormStep[] = [];

  // 1. startStep から next/choices[].next の順にトラバースして出現順を作る
  const queue: string[] = [schema.startStep];
  while (queue.length > 0) {
    const stepId = queue.shift()!;
    if (visited.has(stepId)) continue;
    visited.add(stepId);
    const step = schema.steps?.[stepId] as FormStep | undefined;
    if (!step) continue;
    ordered.push(step);
    queue.push(...nextStepIds(step));
  }

  // 2. トラバース外のステップ (孤立) も最後にカバー
  for (const [stepId, step] of Object.entries(schema.steps ?? {})) {
    if (!visited.has(stepId)) ordered.push(step);
  }

  const fieldKeys = ordered.map(stepField).filter((field) => !!field);
  return Array.from(new Set(fieldKeys as string[]));
}

function buildCsv(
  rows: readonly { submittedAt: Date; status: string; answers: unknown }[],
  columnKeys: readonly string[],
): string {
  const header = ['受信日時', 'ステータス', ...columnKeys];
  const lines: string[] = [header.map(escapeCsv).join(',')];
  for (const row of rows) {
    const answers = (row.answers ?? {}) as Record<string, unknown>;
    const values: string[] = [
      escapeCsv(row.submittedAt.toISOString()),
      escapeCsv(row.status),
    ];
    for (const k of columnKeys) {
      values.push(escapeCsv(toCsvValue(answers[k])));
    }
    lines.push(values.join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

// メソッドチェーンで定義する。frontend と共有する型（src/rpc-types.ts）を導くため。
const app = new Hono()
  .get('/', async (c) => {
    const tenant = c.get('tenant');
    const rows = await db
      .select({
        id: submissions.id,
        tenantId: submissions.tenantId,
        formId: submissions.formId,
        lineUserId: submissions.lineUserId,
        answers: submissions.answers,
        status: submissions.status,
        submittedAt: submissions.submittedAt,
      })
      .from(submissions)
      .where(eq(submissions.tenantId, tenant.id))
      .orderBy(desc(submissions.submittedAt))
      .limit(100);
    return c.json(rows);
  })

  /**
   * CSV エクスポート (フォーム指定必須)
   * GET /api/v1/submissions/export?formId=<uuid>
   *
   * ヘッダ: 受信日時 / ステータス / <form.schemaから抽出した field の順> / <回答にだけ存在するキーの昇順>
   * 項目名の変更・項目の削除で現在の schema に無くなったキーも、回答に残っていれば末尾の列に出す
   * 文字コード: UTF-8 (BOM付き) → Excel で開いても文字化けしない
   */
  .get('/export', async (c) => {
    const tenant = c.get('tenant');
    const formId = c.req.query('formId');
    if (!formId) return c.text('formId query parameter is required', 400);
    // UUID の形でない formId は、存在しないフォームと同じ 404 にする
    if (!isUuid(formId)) return c.text('Form not found', 404);

    // フォーム取得 (テナントスコープ)
    const [form] = await db
      .select({ name: forms.name, schema: forms.schema })
      .from(forms)
      .where(and(eq(forms.id, formId), eq(forms.tenantId, tenant.id)))
      .limit(1);
    if (!form) return c.text('Form not found', 404);

    const fieldKeys = collectSchemaFieldKeys(parseFormSchema(form.schema));

    // submissions 取得
    const rows = await db
      .select({
        submittedAt: submissions.submittedAt,
        status: submissions.status,
        answers: submissions.answers,
      })
      .from(submissions)
      .where(
        and(
          eq(submissions.formId, formId),
          eq(submissions.tenantId, tenant.id),
        ),
      )
      .orderBy(desc(submissions.submittedAt));

    // 項目名の変更・項目の削除で schema から外れたキーも、回答にあれば列にする
    const columnKeys = [
      ...fieldKeys,
      ...collectExtraAnswerKeys(
        rows.map((row) => row.answers),
        fieldKeys,
      ),
    ];

    const csv = buildCsv(rows, columnKeys);

    const filename = buildFilename(form.name);

    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header(
      'Content-Disposition',
      `attachment; filename="${asciiFallback(form.name)}.csv"; filename*=UTF-8''${filename}`,
    );
    return c.body(csv);
  });

/**
 * 回答にだけ存在するキー (現在の schema の field に無いキー) を昇順で返す。
 * 並びを決定的にして、同じデータなら同じ列順の CSV にする。
 * answers がプレーンなオブジェクトでない行 (null / 配列 / 文字列など) は、
 * Object.keys が添字や文字位置を返してしまうため対象外にする。
 */
export function collectExtraAnswerKeys(
  answersList: readonly unknown[],
  knownKeys: readonly string[],
): string[] {
  const known = new Set(knownKeys);
  const extra = new Set<string>();
  for (const answers of answersList) {
    if (typeof answers !== 'object' || answers === null) continue;
    if (Array.isArray(answers)) continue;
    for (const key of Object.keys(answers)) {
      if (!known.has(key)) extra.add(key);
    }
  }
  return Array.from(extra).sort();
}

const CSV_ESCAPE_TEST = /[",\r\n]/;
const CSV_ESCAPE_REPLACE = /"/g;

// 現スキーマ (forms/types.ts) では answers 値は実質的に string のみだが、
// 将来 number/boolean 型 step を追加した際に escapeCsv が型を保持したまま
// 受け取れるよう契約を明示する
export type CsvExportableValue = string | number | boolean | null | undefined;

// 送信が取り消された回答の表示。管理画面の frontend/src/components/UnsentNotice.tsx と同じ文言にする
const UNSENT_ANSWER_TEXT = '送信が取り消されました';

// answers は jsonb (unknown) のため、型アサーションではなく実行時の型ガードで
// CsvExportableValue に正規化する。想定外の object / array は JSON 文字列化
// してフォールバック (CSV 上で値が失われないようにする)。
// null は、送信が取り消されて消した回答 (lib/line/event-handler.ts の eraseUnsentAnswers)。
// 答えていない項目 (undefined) の空欄と区別できるように文言を出す。
export function toCsvValue(value: unknown): CsvExportableValue {
  if (value === undefined) return undefined;
  if (value === null) return UNSENT_ANSWER_TEXT;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  return JSON.stringify(value);
}

export function escapeCsv(value: CsvExportableValue): string {
  if (typeof value === 'number')
    return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return String(value);
  if (value == null) return '';

  let sanitized = value;
  // 防御的対策: CSVインジェクション (式インジェクション) を防ぐため、
  // 特定の文字で始まる場合はシングルクォートを前置する
  if (/^\s*[=+\-@\t\r\n]/.test(sanitized)) {
    sanitized = "'" + sanitized;
  }

  if (CSV_ESCAPE_TEST.test(sanitized)) {
    return '"' + sanitized.replace(CSV_ESCAPE_REPLACE, '""') + '"';
  }
  return sanitized;
}

function asciiFallback(name: string): string {
  // 非ASCII文字を '_' に置換したフォールバック名 (互換性目的)
  return name.replace(/[^\x20-\x7E]/g, '_') || 'submissions';
}

function buildFilename(formName: string): string {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const safe = formName.replace(/[\\/:*?"<>|]/g, '_');
  return encodeURIComponent(`${safe}_${stamp}.csv`);
}

export default app;
export type SubmissionsRoute = typeof app;
