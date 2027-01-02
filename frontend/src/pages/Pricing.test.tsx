import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Pricing from './Pricing';
import { api, ApiError } from '../lib/api';
import { useSession } from '../lib/auth-client';

// ApiError は本物を使い、画面が instanceof で判定できるようにする
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: { createCheckout: vi.fn() },
}));
vi.mock('../lib/auth-client', () => ({ useSession: vi.fn() }));

const FALLBACK_MESSAGE = 'アップグレード処理に失敗しました';

describe('Pricing', () => {
  const alert = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('alert', alert);
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: 'user-1' } },
    } as unknown as ReturnType<typeof useSession>);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function upgradeAndFailWith(error: Error) {
    vi.mocked(api.createCheckout).mockRejectedValue(error);
    render(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Pro プランを始める' }));
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
  }

  it.each([
    [400, '既に Pro プランです'],
    [409, '申し込みを処理中です。少し待ってからやり直してください'],
  ])('API が %i を返したら、API の文言を表示する', async (status, message) => {
    await upgradeAndFailWith(
      new ApiError(status, JSON.stringify({ error: message })),
    );

    expect(alert).toHaveBeenCalledWith(message);
  });

  it.each([
    [
      'API が 500 を返した',
      new ApiError(500, JSON.stringify({ error: 'Internal Server Error' })),
    ],
    ['API の応答に文言が無い', new ApiError(409, 'Conflict')],
    ['通信に失敗した', new TypeError('Failed to fetch')],
  ])('%s ときは、共通の文言を表示する', async (_, error) => {
    await upgradeAndFailWith(error);

    expect(alert).toHaveBeenCalledWith(FALLBACK_MESSAGE);
  });
});
