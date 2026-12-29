import { inspect } from 'node:util';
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

type Level = 'info' | 'warn' | 'error' | 'debug';

const SEVERITY = {
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  debug: 'DEBUG',
} as const satisfies Record<Level, string>;

function findError(args: unknown[]): Error | undefined {
  for (const arg of args) {
    if (arg instanceof Error) return arg;
    if (isTraversable(arg)) {
      const err: unknown = Reflect.get(arg, 'err');
      if (err instanceof Error) return err;
    }
  }
  return undefined;
}

function findOperation(args: unknown[]): string | undefined {
  for (const arg of args) {
    if (!isTraversable(arg)) continue;
    const operation: unknown = Reflect.get(arg, 'operation');
    if (typeof operation === 'string') return operation;
  }
  return undefined;
}

// 失敗の種類を表す識別子。cause をたどって最初に見つかった code を使い、無ければ例外の名前にする
function errorCode(error: Error): string {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const code: unknown = Reflect.get(current, 'code');
    if (typeof code === 'string' && code !== '') return code;
    current = current.cause;
  }
  return error.name;
}

// node_modules の外のファイルを指すフレームがあるか。
// native や node: の内部フレームはファイルのパスを持たないため、数えない
function hasAppFrame(error: Error): boolean {
  const header = `${error.name}: ${error.message}`;
  const stack = error.stack ?? '';
  // メッセージの中の「at ...」をフレームと取り違えないよう、先頭のメッセージを除いてから調べる
  const frames = stack.startsWith(header) ? stack.slice(header.length) : stack;
  return frames
    .split('\n')
    .some(
      (line) =>
        /^\s+at (?:.*\()?(?:file:\/\/)?\/.*:\d+:\d+\)?$/.test(line) &&
        !line.includes('/node_modules/'),
    );
}

// Error Reporting が読むフィールドを返す。
// スタックトレースがあると例外の型と上位のフレームでまとめられ、ライブラリのフレームは無視される。
// DB の失敗はライブラリのフレームしか持たないため、stack_trace を付けると別々の処理の失敗が
// 1 つのグループになり、2 件目以降が通知されない。その場合は処理名と原因で分ける。
// https://docs.cloud.google.com/error-reporting/docs/grouping-errors
function errorReportingFields(args: unknown[]): Record<string, unknown> {
  const serviceContext = {
    service: process.env.K_SERVICE,
    version: process.env.K_REVISION,
  };
  const err = findError(args);
  if (err && hasAppFrame(err)) {
    return { serviceContext, stack_trace: err.stack };
  }
  const operation = findOperation(args) ?? 'unspecified';
  return {
    '@type':
      'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
    serviceContext,
    context: {
      reportLocation: {
        functionName: err ? `${operation} ${errorCode(err)}` : operation,
      },
    },
  };
}

// JSON.stringify は Error を {} にし、BigInt では例外を投げる
function toJsonValue(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (!(value instanceof Error)) return value;
  return {
    name: value.name,
    message: value.message,
    ...Object.fromEntries(Object.entries(value)),
    stack: value.stack,
    cause: value.cause,
  };
}

// Cloud Logging が 1 件のログとして読む 1 行の JSON を作る
function formatEntry(level: Level, args: unknown[]): string {
  const [first, ...rest] = args;
  const hasMessage = typeof first === 'string';
  const entry = {
    severity: SEVERITY[level],
    message: hasMessage ? first : inspect(first, { depth: 0 }),
    ...(level === 'error' ? errorReportingFields(args) : {}),
  };
  const details = hasMessage ? rest : args;
  if (details.length === 0) return JSON.stringify(entry);
  try {
    return JSON.stringify({ ...entry, args: details }, toJsonValue);
  } catch {
    // 循環参照を持つクラスのインスタンスなど、JSON にできない値は文字列にして残す
    return JSON.stringify({ ...entry, args: inspect(details) });
  }
}

function write(level: Level, args: unknown[]): void {
  const redacted = redactArgs(args);
  // K_SERVICE は Cloud Run が設定する。手元の開発とテストでは読みやすい出力のままにする
  if (process.env.K_SERVICE) {
    console[level](formatEntry(level, redacted));
  } else {
    console[level](...redacted);
  }
}

// error に渡すオブジェクトの err は例外、operation は処理の名前として扱う。
// operation は Error Reporting のグループを分ける値になるため、ID のように毎回変わる値を入れない
export const logger = {
  info: (...args: unknown[]): void => write('info', args),
  warn: (...args: unknown[]): void => write('warn', args),
  error: (...args: unknown[]): void => write('error', args),
  debug: (...args: unknown[]): void => write('debug', args),
} as const;
