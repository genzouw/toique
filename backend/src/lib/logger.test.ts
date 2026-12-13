import { describe, it, expect, vi, afterEach } from 'vitest';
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
