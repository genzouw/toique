import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { logger } from '../lib/logger.js';
import { resetMailerCache } from '../lib/mail/index.js';
import app from './contact.js';

vi.mock('../db.js', () => ({
  default: {
    insert: () => ({
      values: () => ({ returning: async () => [{ id: 'contact-id' }] }),
    }),
  },
}));
vi.mock('../auth/better-auth.js', () => ({
  auth: { api: { getSession: async () => null } },
}));

// notifyContact と ResendAdapter は実物を使い、外部との通信だけを差し替える
const fetchMock = vi.fn<typeof fetch>();

function postContact() {
  let responded = false;
  const response = Promise.resolve(
    app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'test-name',
        email: 'test@example.com',
        category: 'other',
        subject: 'test-subject',
        body: 'test-body',
      }),
    }),
  ).then((res) => {
    responded = true;
    return res;
  });
  return { response, hasResponded: () => responded };
}

// 応答を待たない実装なら、この間に応答が返る
async function waitUntilSending() {
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function expectSuccess(response: Promise<Response>) {
  const res = await response;
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, id: 'contact-id' });
}

describe('POST /contact の通知メール', () => {
  beforeEach(() => {
    vi.stubEnv('MAIL_DRIVER', 'resend');
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    vi.stubEnv('MAIL_FROM', 'noreply@example.com');
    vi.stubEnv('OPERATOR_EMAILS', 'op@example.com');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    resetMailerCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetMailerCache();
  });

  it('各項目が上限ちょうどの長さなら受け付ける', async () => {
    fetchMock.mockResolvedValue(Response.json({ id: 'email-id' }));

    const response = app.request('/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // レート制限の枠を他のテストと分ける
        'x-forwarded-for': '192.0.2.1',
      },
      body: JSON.stringify({
        name: 'a'.repeat(100),
        email: `${'a'.repeat(188)}@example.com`,
        category: 'other',
        subject: 'a'.repeat(200),
        body: 'a'.repeat(5000),
        url: 'a'.repeat(500),
      }),
    });

    const res = await response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: 'contact-id' });
  });

  it('送信が終わるまで応答しない', async () => {
    let finishSending!: (res: Response) => void;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        finishSending = resolve;
      }),
    );

    const { response, hasResponded } = postContact();
    await waitUntilSending();
    expect(hasResponded()).toBe(false);

    finishSending(Response.json({ id: 'email-id' }));
    await expectSuccess(response);
  });

  it('送信先が応答しないときは 5 秒で打ち切り、成功を返す', async () => {
    const timeout = new AbortController();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(timeout.signal);
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    // Resend SDK は中断をログに出すため、テストの出力から除く
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );

    const { response, hasResponded } = postContact();
    await waitUntilSending();
    expect(timeoutSpy).toHaveBeenCalledWith(5_000);
    expect(hasResponded()).toBe(false);

    timeout.abort();
    await expectSuccess(response);
    expect(errorSpy).toHaveBeenCalledWith(
      '[notify-contact] failed to send',
      new Error('Resend send timed out: delivery status unknown'),
    );
  });

  it('送信が失敗しても成功を返す', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(
      Response.json(
        { name: 'application_error', message: 'unavailable' },
        { status: 500 },
      ),
    );

    await expectSuccess(postContact().response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '[notify-contact] failed to send',
      new Error('Resend send failed: application_error: unavailable'),
    );
  });

  it('通知の初期化に失敗しても成功を返す', async () => {
    // 途中に改行を含むキーは、存在チェックを通っても Resend の生成で例外になる
    vi.stubEnv('RESEND_API_KEY', 'test\nkey');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    await expectSuccess(postContact().response);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      '[notify-contact] failed to send',
      expect.any(TypeError),
    );
  });
});
