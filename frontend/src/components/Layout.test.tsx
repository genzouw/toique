import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import Layout from './Layout';
import { useSession } from '../lib/auth-client';
import { api } from '../lib/api';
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
