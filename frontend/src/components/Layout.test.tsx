import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import Layout from './Layout';
import { useSession } from '../lib/auth-client';
import { api, type UsageResponse } from '../lib/api';
import { clearAdminAuth, setAdminAuth } from '../lib/admin-auth';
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

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Layout />
    </MemoryRouter>,
  );
}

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
async function renderLayoutAsOperator() {
  renderLayout();
  await screen.findByRole('link', { name: '運営者エリア' });
}

describe('Layout の利用上限バナー', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAdminAuth('YWRtaW46Y29ycmVjdHBhc3N3b3Jk');
    vi.mocked(useSession).mockReturnValue(mockAuthedSession());
    vi.mocked(api.getAdminMe).mockResolvedValue({
      user: { id: 'operator', email: 'operator@example.com', name: 'Operator' },
    });
  });

  it('上限に達していない Pro のテナントにはバナーを出さない', async () => {
    vi.mocked(api.getUsage).mockResolvedValue(proUsage(1));

    await renderLayoutAsOperator();

    expect(screen.queryByText(/利用上限に/)).not.toBeInTheDocument();
  });

  it('上限に達したリソースがあればバナーを出す', async () => {
    vi.mocked(api.getUsage).mockResolvedValue(proUsage(5));

    await renderLayoutAsOperator();

    expect(
      screen.getByText(/利用上限に達しているリソースがあります。/),
    ).toBeInTheDocument();
  });
});

describe('Layout の運営者判定', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAdminAuth();
    vi.mocked(useSession).mockReturnValue(mockAuthedSession());
    vi.mocked(api.getUsage).mockRejectedValue(new Error('network'));
  });

  it('運営者の資格情報を持たないときは getAdminMe を呼ばず、運営者エリアを出さない', async () => {
    renderLayout();

    await waitFor(() => {
      expect(api.getUsage).toHaveBeenCalled();
    });
    expect(api.getAdminMe).not.toHaveBeenCalled();
    expect(screen.queryByText('運営者エリア')).not.toBeInTheDocument();
  });

  it('運営者の資格情報を持ち、認証に通ったときは運営者エリアを出す', async () => {
    setAdminAuth('YWRtaW46Y29ycmVjdHBhc3N3b3Jk');
    vi.mocked(api.getAdminMe).mockResolvedValue({
      user: { id: '1', email: 'admin@example.com', name: 'admin' },
    });

    renderLayout();

    expect(await screen.findByText('運営者エリア')).toBeInTheDocument();
    expect(api.getAdminMe).toHaveBeenCalledTimes(1);
  });
});
