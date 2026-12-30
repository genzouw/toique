import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { APIError } from 'better-auth/api';
import { DrizzleQueryError, eq } from 'drizzle-orm';
import postgres from 'postgres';
import db from '../db.js';
import { lineChannels, tenants } from '../schema.js';
import { logger } from './logger.js';

const CREDENTIAL = 'CREDENTIAL_MARKER_logger_test';
const TOKEN = 'TOKEN_MARKER_logger_test';

// console に渡った引数を、列挙できないプロパティと stack まで含めて文字列にする
function printed(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls
    .map((args) => inspect(args, { depth: null, showHidden: true }))
    .join('\n');
}

function queryErrorWithSecrets(): DrizzleQueryError {
  const cause = new postgres.PostgresError({
    message: `invalid input syntax for type uuid: "${CREDENTIAL}"`,
    code: '22P02',
    detail: `Failing row contains (${CREDENTIAL}, ${TOKEN}).`,
    table_name: 'line_channels',
  });
  // 改行を含む値でも、stack の先頭の置き換えから値がはみ出さないことを確かめる
  return new DrizzleQueryError(
    'insert into "line_channels" ("channel_secret", "channel_access_token") values ($1, $2)',
    [CREDENTIAL, `${TOKEN}\n    at fake (evil.js:1:1)`],
    cause,
  );
}

// 本番の DB の失敗と同じく、ライブラリと内部のフレームだけを持たせる
const LIBRARY_FRAMES = [
  '    at queryWithCache (/app/node_modules/drizzle-orm/pg-core/session.js:41:15)',
  '    at processTicksAndRejections (native:7:39)',
].join('\n');

describe('logger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('info delegates to console.info', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    logger.info('hello', 1);
    expect(spy).toHaveBeenCalledWith('hello', 1);
  });

  it('warn delegates to console.warn', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logger.warn('warn-msg');
    expect(spy).toHaveBeenCalledWith('warn-msg');
  });

  it('error delegates to console.error', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('boom');
    logger.error('failure', err);
    expect(spy).toHaveBeenCalledWith('failure', err);
  });

  it('debug delegates to console.debug', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    logger.debug({ foo: 'bar' });
    expect(spy).toHaveBeenCalledWith({ foo: 'bar' });
  });

  it('drops query parameters of a failed query but keeps the error code and constraint name', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [tenant] = await db
      .insert(tenants)
      .values({ name: 'Logger Test Tenant' })
      .returning({ id: tenants.id });
    const channel = {
      tenantId: tenant!.id,
      channelId: `logger-test-${randomUUID()}`,
      channelSecret: CREDENTIAL,
      channelAccessToken: TOKEN,
      displayName: 'Logger Test',
    };

    let err: unknown;
    try {
      await db.insert(lineChannels).values(channel);
      err = await db
        .insert(lineChannels)
        .values(channel)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
    } finally {
      // cascade で line_channels も消える
      await db.delete(tenants).where(eq(tenants.id, tenant!.id));
    }
    expect(err).toBeInstanceOf(DrizzleQueryError);

    logger.error('Unhandled exception', { method: 'POST', path: '/x', err });

    // 呼び出し元が持つ元の例外は書き換えない
    expect((err as DrizzleQueryError).params).toContain(CREDENTIAL);
    const [, context] = spy.mock.calls[0]!;
    const logged = (context as { err: Error }).err;
    const output = `${printed(spy)}\n${logged.stack}`;
    expect(output).not.toContain(CREDENTIAL);
    expect(output).not.toContain(TOKEN);
    expect(output).toContain('23505');
    expect(output).toContain('line_channels_channel_id_unique');
    // Bun の console.error は Error でない cause を表示しないため、自身のプロパティに残っていることを確かめる
    expect(logged).toMatchObject({
      code: '23505',
      constraint_name: 'line_channels_channel_id_unique',
      table_name: 'line_channels',
    });
    // stack は先頭だけを置き換え、クエリが失敗した箇所のフレームを残す
    expect(logged.stack).toMatch(
      /^DrizzleQueryError: Failed query: insert into "line_channels"[^\n]*\n\s+at .*drizzle-orm/,
    );
  });

  it.each([
    ['as an argument', (err: unknown) => [err]],
    ['inside an object', (err: unknown) => [{ err }]],
    ['inside an array', (err: unknown) => [[err]]],
  ])('drops values from a query error passed %s at every level', (_, wrap) => {
    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      const spy = vi.spyOn(console, level).mockImplementation(() => {});
      logger[level](...wrap(queryErrorWithSecrets()));
      const output = printed(spy);
      expect(output).not.toContain(CREDENTIAL);
      expect(output).not.toContain(TOKEN);
      expect(output).not.toContain('evil.js');
      expect(output).toContain('22P02');
    }
  });

  it('drops values from a query error wrapped as the cause of another error', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const queryError = queryErrorWithSecrets();
    // better-auth がセッション取得の失敗を投げ直す形
    const apiError = APIError.from(
      'INTERNAL_SERVER_ERROR',
      { code: 'FAILED_TO_GET_SESSION', message: 'Failed to get session' },
      { cause: queryError },
    );

    logger.error('Unhandled exception', {
      err: new Error('outer', { cause: apiError }),
    });

    const output = printed(spy);
    expect(output).not.toContain(CREDENTIAL);
    expect(output).not.toContain(TOKEN);
    expect(output).toContain('Failed to get session');
    expect(output).toContain('INTERNAL_SERVER_ERROR');
    expect(output).toContain('22P02');
    expect(apiError.cause).toBe(queryError);
  });

  it('passes through an error whose cause needs no redaction', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('outer', { cause: new Error('inner') });
    logger.error(err);
    expect(spy.mock.calls[0]![0]).toBe(err);
  });

  it('does not throw when the cause of a query error is not an object', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new DrizzleQueryError(
      'select $1',
      [CREDENTIAL],
      'boom' as never,
    );
    expect(() => logger.error('failure', err)).not.toThrow();
    expect(printed(spy)).not.toContain(CREDENTIAL);
  });

  it('keeps circular references printable', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const context: Record<string, unknown> = { err: queryErrorWithSecrets() };
    context.self = context;
    logger.error('failure', context);
    const output = printed(spy);
    expect(output).not.toContain(CREDENTIAL);
    expect(output).toContain('[Circular]');
  });
});

describe('logger on Cloud Run', () => {
  beforeEach(() => {
    vi.stubEnv('K_SERVICE', 'toique-backend');
    vi.stubEnv('K_REVISION', 'toique-backend-1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // 出力が 1 行の JSON であることを確かめて、中身を返す
  function logged(
    level: 'info' | 'warn' | 'error' | 'debug',
    ...args: unknown[]
  ): Record<string, unknown> {
    const spy = vi.spyOn(console, level).mockImplementation(() => {});
    logger[level](...args);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]).toHaveLength(1);
    const line = spy.mock.calls[0]![0] as string;
    expect(line).not.toContain('\n');
    return JSON.parse(line) as Record<string, unknown>;
  }

  it.each([
    ['info', 'INFO'],
    ['warn', 'WARNING'],
    ['debug', 'DEBUG'],
  ] as const)('writes %s as one line of JSON', (level, severity) => {
    // Error Reporting が読むフィールドは error にだけ付ける
    expect(logged(level, 'hello\nworld', { a: 1 })).toEqual({
      severity,
      message: 'hello\nworld',
      args: [{ a: 1 }],
    });
  });

  it.each([
    ['as an argument', (err: Error) => err],
    ['as err', (err: Error) => ({ operation: 'op', err })],
  ])('puts the stack trace of an app error passed %s', (_, wrap) => {
    const err = new TypeError('boom');
    err.stack = `TypeError: boom\n    at handleLineEvent (/app/dist/lib/line/event-handler.js:120:11)\n${LIBRARY_FRAMES}`;

    const entry = logged('error', 'failure', wrap(err));

    expect(entry).toMatchObject({
      severity: 'ERROR',
      message: 'failure',
      serviceContext: {
        service: 'toique-backend',
        version: 'toique-backend-1',
      },
      stack_trace: err.stack,
    });
    expect(entry).not.toHaveProperty('@type');
    expect(entry).not.toHaveProperty('context');
  });

  it.each([
    '    at /app/dist/index.js:1:2',
    '    at async handler (file:///app/dist/index.js:1:2)',
  ])('treats %j as an app frame', (frame) => {
    const err = new Error('boom');
    err.stack = `Error: boom\n${LIBRARY_FRAMES}\n${frame}`;
    expect(logged('error', 'failure', err)).toHaveProperty('stack_trace');
  });

  it('groups an error without app frames by operation and cause', () => {
    const err = queryErrorWithSecrets();
    err.stack = `Error: ${err.message}\n${LIBRARY_FRAMES}`;

    const entry = logged('error', 'failure', { operation: 'op', err });

    expect(entry).toMatchObject({
      '@type':
        'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
      serviceContext: { service: 'toique-backend' },
      context: { reportLocation: { functionName: 'op 22P02' } },
      // 原因を調べるためのスタックと識別子は args に残す
      args: [
        {
          err: {
            code: '22P02',
            table_name: 'line_channels',
            stack: expect.stringContaining('queryWithCache') as string,
          },
        },
      ],
    });
    expect(entry).not.toHaveProperty('stack_trace');
    const output = JSON.stringify(entry);
    expect(output).not.toContain(CREDENTIAL);
    expect(output).not.toContain(TOKEN);
  });

  it('does not take a line of the message for an app frame', () => {
    const err = new Error('boom\n    at fake (/app/dist/fake.js:1:1)');
    err.stack = `Error: ${err.message}\n${LIBRARY_FRAMES}`;
    expect(logged('error', 'failure', err)).not.toHaveProperty('stack_trace');
  });

  it('uses the code of the cause when the error has neither code nor stack', () => {
    const err = new Error('outer', {
      cause: Object.assign(new Error('inner'), { code: 'ECONNREFUSED' }),
    });
    err.stack = undefined;

    const entry = logged('error', 'failure', { operation: 'op', err });

    expect(entry).toMatchObject({
      context: { reportLocation: { functionName: 'op ECONNREFUSED' } },
      args: [{ err: { cause: { message: 'inner', code: 'ECONNREFUSED' } } }],
    });
  });

  it('uses the error name when no code is found', () => {
    const err = new TypeError('boom');
    err.stack = undefined;
    expect(logged('error', 'failure', err)).toMatchObject({
      context: { reportLocation: { functionName: 'unspecified TypeError' } },
    });
  });

  it('reports a failure without an Error', () => {
    expect(
      logged('error', '[line-webhook] invalid payload', { issues: ['x'] }),
    ).toMatchObject({
      message: '[line-webhook] invalid payload',
      '@type': expect.stringContaining('ReportedErrorEvent') as string,
      context: { reportLocation: { functionName: 'unspecified' } },
      args: [{ issues: ['x'] }],
    });
  });

  it('keeps an entry whose arguments cannot be converted to JSON', () => {
    class Node {
      self = this;
      name = 'cyclic-node';
    }
    const entry = logged('error', 'failure', new Node(), 1n);
    expect(entry).toMatchObject({ severity: 'ERROR', message: 'failure' });
    expect(entry.args).toContain('cyclic-node');
    expect(logged('info', 'big', 1n)).toMatchObject({ args: ['1'] });
  });

  it('accepts a first argument that is not a string', () => {
    const entry = logged('error', new Error('boom'));
    expect(entry.message).toContain('boom');
    expect(entry).toMatchObject({ args: [{ message: 'boom' }] });
  });
});
