import type { ReactElement } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import AdminLayout from './AdminLayout';
import Layout from './Layout';
import { useSession } from '../lib/auth-client';
import { api } from '../lib/api';
import { mockAuthedSession } from '../test/auth-mocks';

vi.mock('../lib/auth-client', () => ({
  useSession: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  api: { getUsage: vi.fn(), getAdminMe: vi.fn() },
}));
vi.mock('../pages/Landing', () => ({ default: Broken }));

function Broken(): never {
  throw new Error('描画の失敗');
}

describe('RenderErrorBoundary', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(useSession).mockReturnValue(mockAuthedSession());
    vi.mocked(api.getUsage).mockRejectedValue(new Error('network'));
  });

  it.each<[string, ReactElement]>([
    ['管理画面', <Layout />],
    ['運営者画面', <AdminLayout />],
  ])(
    '%sの描画に失敗してもメニューを残し、別の画面へ移ると案内を消す',
    async (_name, layout) => {
      render(
        <MemoryRouter initialEntries={['/broken']}>
          <Routes>
            <Route element={layout}>
              <Route path="/broken" element={<Broken />} />
              <Route path="/ok" element={<p>別の画面</p>} />
            </Route>
          </Routes>
          <Link to="/ok">別の画面へ</Link>
        </MemoryRouter>,
      );

      expect(screen.getByTestId('render-error-fallback')).toHaveTextContent(
        '再読み込み',
      );
      expect(screen.getByRole('navigation')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('link', { name: '別の画面へ' }));

      expect(await screen.findByText('別の画面')).toBeInTheDocument();
      expect(
        screen.queryByTestId('render-error-fallback'),
      ).not.toBeInTheDocument();
    },
  );

  it('公開ページの描画に失敗すると案内を出す', () => {
    render(<App />);

    expect(screen.getByTestId('render-error-fallback')).toHaveTextContent(
      '再読み込み',
    );
  });
});
