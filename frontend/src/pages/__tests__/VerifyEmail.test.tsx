import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VerifyEmail from '../VerifyEmail';

vi.mock('../../lib/api-base-url', () => ({
  API_BASE_URL: 'https://api.example.test',
}));

const fetchMock = vi.fn<typeof fetch>();

function renderPage(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <VerifyEmail />
    </MemoryRouter>,
  );
}

describe('VerifyEmail', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('トークンを URL に載せず POST の本文で送り、成功を表示する', async () => {
    fetchMock.mockResolvedValue(Response.json({ status: true, user: null }));

    renderPage('/verify-email?token=secret-token-value');

    expect(screen.getByText('確認中…')).toBeInTheDocument();
    expect(
      await screen.findByText(/メールアドレスの確認が完了しました/),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/api/v1/verify-email');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify({ token: 'secret-token-value' }));
  });

  it.each([
    ['TOKEN_EXPIRED', /有効期限が切れています/],
    ['INVALID_TOKEN', /確認用リンクが無効です/],
    ['USER_NOT_FOUND', /確認に失敗しました \(USER_NOT_FOUND\)/],
  ])('%s の応答では理由を表示する', async (code, message) => {
    fetchMock.mockResolvedValue(
      Response.json({ code, message: code }, { status: 401 }),
    );

    renderPage('/verify-email?token=t');

    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('JSON でない失敗の応答では、ステータスを表示する', async () => {
    fetchMock.mockResolvedValue(new Response('Bad Gateway', { status: 502 }));

    renderPage('/verify-email?token=t');

    expect(
      await screen.findByText(/確認に失敗しました \(HTTP 502\)/),
    ).toBeInTheDocument();
  });

  it('通信に失敗したら、再読み込みを案内する', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    renderPage('/verify-email?token=t');

    expect(await screen.findByText(/通信に失敗しました/)).toBeInTheDocument();
  });

  it('トークンが無ければ API を呼ばず、エラーを表示する', () => {
    renderPage('/verify-email');

    expect(
      screen.getByText('確認用トークンが見つかりません。'),
    ).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
