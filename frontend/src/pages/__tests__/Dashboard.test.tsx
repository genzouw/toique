import { render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import Dashboard from '../Dashboard';
import { api } from '../../lib/api';

vi.mock('../../lib/api', () => ({
  api: {
    countMessages: vi.fn(),
    getUsage: vi.fn(),
    createPortalSession: vi.fn(),
  },
}));

const resource = { current: 0, limit: 1 };

describe('Dashboard の契約の導線', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.countMessages).mockResolvedValue({ count: 0 });
  });

  it.each([
    { plan: 'free', hasSubscription: false, upgrade: true, manage: false },
    { plan: 'free', hasSubscription: true, upgrade: true, manage: true },
    { plan: 'pro', hasSubscription: true, upgrade: false, manage: true },
  ])(
    'plan: $plan, hasSubscription: $hasSubscription',
    async ({ plan, hasSubscription, upgrade, manage }) => {
      vi.mocked(api.getUsage).mockResolvedValue({
        plan,
        hasSubscription,
        usage: {
          lineChannels: resource,
          forms: resource,
          submissionsPerMonth: resource,
          members: resource,
        },
      });

      render(
        <MemoryRouter>
          <Dashboard />
        </MemoryRouter>,
      );

      await screen.findByRole('heading', { name: '利用状況' });
      expect(
        screen.queryByRole('link', { name: 'Pro プランにアップグレード' }) !==
          null,
      ).toBe(upgrade);
      expect(
        screen.queryByRole('button', { name: 'サブスクリプション管理' }) !==
          null,
      ).toBe(manage);
    },
  );
});
