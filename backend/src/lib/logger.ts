import { DrizzleQueryError } from 'drizzle-orm';

// DrizzleQueryError は、失敗したクエリのパラメータの値（LINE のチャネルシークレット、問い合わせの本文など）を
// message・stack・params に持つ。cause の PostgresError も detail や message に値を持つことがある。
// ログには、プレースホルダのままの SQL と、cause のうち値を含まない識別子だけを残す。
const CAUSE_FIELDS_TO_KEEP = [
  'code',
  'constraint_name',
  'table_name',
  'column_name',
] as const;

class RedactedQueryError extends Error {
  constructor(source: DrizzleQueryError) {
    super(`Failed query: ${source.query}`);
    this.name = 'DrizzleQueryError';
    // Bun の console.error は Error でない cause を表示しないため、識別子は自身のプロパティに移す
    const cause: unknown = source.cause;
    if (typeof cause === 'object' && cause !== null) {
      for (const field of CAUSE_FIELDS_TO_KEEP) {
        const value: unknown = Reflect.get(cause, field);
        if (typeof value === 'string') Object.assign(this, { [field]: value });
      }
    }
    // 元の stack の先頭（params を含むメッセージ）だけを置き換え、クエリが失敗した箇所のフレームを残す。
    // 先頭が想定と違う形なら、この Error 自身の stack を使う。
    const header = `${source.name}: ${source.message}`;
    if (source.stack?.startsWith(header)) {
      this.stack = `${this.name}: ${this.message}${source.stack.slice(header.length)}`;
    }
  }
}

function isTraversable(value: unknown): value is object {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// better-auth の APIError のように、別の Error が DrizzleQueryError を cause に包むことがある。
// cause を整形した場合だけ、message・name・stack と列挙できるプロパティを引き継いだ Error に置き換える
function redactCause(error: Error, ancestors: Set<object>): Error {
  const cause = redact(error.cause, ancestors);
  if (cause === error.cause) return error;
  // Bun は stack にフレームが無いと Error を作った位置を表示するため、位置を記録せずに作る。
  // APIError は stack を持たないので、記録すると logger.ts が発生箇所に見える
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = 0;
  const copy = new Error(error.message, { cause });
  Error.stackTraceLimit = stackTraceLimit;
  copy.name = error.name;
  if (error.stack) copy.stack = error.stack;
  for (const [key, item] of Object.entries(error)) {
    Object.assign(copy, { [key]: redact(item, ancestors) });
  }
  return copy;
}

// 呼び出し元の値は書き換えない。プレーンなオブジェクト・配列・Error の cause は複製しながら中をたどる
function redact(value: unknown, ancestors: Set<object>): unknown {
  if (value instanceof DrizzleQueryError) return new RedactedQueryError(value);
  if (!(value instanceof Error) && !isTraversable(value)) return value;
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (value instanceof Error) return redactCause(value, ancestors);
    if (Array.isArray(value)) {
      return value.map((item: unknown) => redact(item, ancestors));
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        redact(item, ancestors),
      ]),
    );
  } finally {
    ancestors.delete(value);
  }
}

function redactArgs(args: unknown[]): unknown[] {
  return args.map((arg) => redact(arg, new Set()));
}

export const logger = {
  info: (...args: unknown[]): void => console.info(...redactArgs(args)),
  warn: (...args: unknown[]): void => console.warn(...redactArgs(args)),
  error: (...args: unknown[]): void => console.error(...redactArgs(args)),
  debug: (...args: unknown[]): void => console.debug(...redactArgs(args)),
} as const;
