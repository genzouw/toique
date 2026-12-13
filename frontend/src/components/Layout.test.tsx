import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import Layout from './Layout';
import { useSession } from '../lib/auth-client';
import { api, type UsageResponse } from '../lib/api';
import { mockAuthedSession } from '../test/auth-mocks';

vi.mock('../lib/auth-client', () => ({
  useSession: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  api: {
    getUsage: vi.fn(),
    getAdminMe: vi.fn(),
  },
}));

function proUsage(lineChannels: number): UsageResponse {
  return {
    plan: 'pro',
    hasSubscription: true,
    usage: {
      lineChannels: { current: lineChannels, limit: 5 },
      forms: { current: 2, limit: -1 },
      submissionsPerMonth: { current: 10, limit: 3000 },
    },
  };
}

// getUsage と getAdminMe はこの順に呼ばれ、どちらも解決済みの Promise を返す。
// 運営者エリアのリンクが出た時点で、バナーの判定も終わっている。
async function renderLayout() {
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Layout />
    </MemoryRouter>,
  );
  await screen.findByRole('link', { name: '運営者エリア' });
}

describe('Layout の利用上限バナー', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSession).mockReturnValue(mockAuthedSession());
    vi.mocked(api.getAdminMe).mockResolvedValue({
      user: { id: 'operator', email: 'operator@example.com', name: 'Operator' },
    });
  });

  it('上限に達していない Pro のテナントにはバナーを出さない', async () => {
    vi.mocked(api.getUsage).mockResolvedValue(proUsage(1));

    await renderLayout();

    expect(screen.queryByText(/利用上限に/)).not.toBeInTheDocument();
  });

  it('上限に達したリソースがあればバナーを出す', async () => {
    vi.mocked(api.getUsage).mockResolvedValue(proUsage(5));

    await renderLayout();

    expect(
      screen.getByText(/利用上限に達しているリソースがあります。/),
    ).toBeInTheDocument();
  });
});
