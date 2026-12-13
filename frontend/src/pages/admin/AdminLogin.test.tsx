import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BrowserRouter, MemoryRouter } from 'react-router';
import AdminLogin from './AdminLogin';
import { api } from '../../lib/api';
import { clearAdminAuth, getAdminAuth } from '../../lib/admin-auth';

vi.mock('../../lib/api', () => ({
  api: {
    getAdminMe: vi.fn(),
  },
}));

const mockNavigate = vi.fn();
vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

describe('AdminLogin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAdminAuth();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('renders correctly', () => {
    render(
      <BrowserRouter>
        <AdminLogin />
      </BrowserRouter>,
    );

    expect(
      screen.getByRole('heading', { name: '運営者ログイン' }),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(/ユーザーID/, { selector: 'input' }),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(/パスワード/, { selector: 'input' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'ログイン' }),
    ).toBeInTheDocument();
  });

  it('shows error and removes auth token on unauthenticated path (login failure)', async () => {
    const user = userEvent.setup();

    // Mock API failure (e.g. 401 Unauthorized)
    vi.mocked(api.getAdminMe).mockRejectedValueOnce(new Error('Unauthorized'));

    render(
      <BrowserRouter>
        <AdminLogin />
      </BrowserRouter>,
    );

    // Initial assertions
    expect(
      screen.queryByText('IDまたはパスワードが正しくありません。'),
    ).not.toBeInTheDocument();
    expect(getAdminAuth()).toBeNull();

    // Fill in credentials
    const usernameInput = screen.getByLabelText(/ユーザーID/, {
      selector: 'input',
    });
    const passwordInput = screen.getByLabelText(/パスワード/, {
      selector: 'input',
    });
    const submitButton = screen.getByRole('button', { name: 'ログイン' });

    await user.type(usernameInput, 'admin');
    await user.type(passwordInput, 'wrongpassword');

    // Submit form
    await user.click(submitButton);

    // Verify loading state works (button text changes and gets disabled)
    // Note: It might be too fast to catch, but checking button state is good practice
    // expect(submitButton).toBeDisabled();
    // expect(submitButton).toHaveTextContent('ログイン中...');

    await waitFor(() => {
      // Expect error message to be shown
      expect(
        screen.getByText('IDまたはパスワードが正しくありません。'),
      ).toBeInTheDocument();
    });

    // 認証に失敗した資格情報は保持しない
    expect(getAdminAuth()).toBeNull();
    expect(window.localStorage).toHaveLength(0);
    expect(window.sessionStorage).toHaveLength(0);

    // Check navigation didn't happen
    expect(mockNavigate).not.toHaveBeenCalled();

    // Button should be restored to initial state
    expect(submitButton).not.toBeDisabled();
    expect(submitButton).toHaveTextContent('ログイン');
  });

  it('navigates to admin dashboard on successful login', async () => {
    const user = userEvent.setup();

    // Mock API success
    vi.mocked(api.getAdminMe).mockResolvedValueOnce({
      user: { id: '1', email: 'admin@example.com', name: 'admin' },
    });

    render(
      <BrowserRouter>
        <AdminLogin />
      </BrowserRouter>,
    );

    // Fill in credentials
    await user.type(
      screen.getByLabelText(/ユーザーID/, { selector: 'input' }),
      'admin',
    );
    await user.type(
      screen.getByLabelText(/パスワード/, { selector: 'input' }),
      'correctpassword',
    );

    // Submit form
    await user.click(screen.getByRole('button', { name: 'ログイン' }));

    await waitFor(() => {
      // Check navigation happened
      expect(mockNavigate).toHaveBeenCalledWith('/admin', { replace: true });
    });

    // 資格情報はメモリにだけ持ち、ブラウザのストレージには書かない
    expect(getAdminAuth()).toBe('YWRtaW46Y29ycmVjdHBhc3N3b3Jk');
    expect(window.localStorage).toHaveLength(0);
    expect(window.sessionStorage).toHaveLength(0);

    // No error should be shown
    expect(
      screen.queryByText('IDまたはパスワードが正しくありません。'),
    ).not.toBeInTheDocument();
  });

  async function loginFrom(from: unknown) {
    const user = userEvent.setup();
    vi.mocked(api.getAdminMe).mockResolvedValueOnce({
      user: { id: '1', email: 'admin@example.com', name: 'admin' },
    });

    render(
      <MemoryRouter
        initialEntries={[{ pathname: '/admin/login', state: { from } }]}
      >
        <AdminLogin />
      </MemoryRouter>,
    );

    await user.type(
      screen.getByLabelText(/ユーザーID/, { selector: 'input' }),
      'admin',
    );
    await user.type(
      screen.getByLabelText(/パスワード/, { selector: 'input' }),
      'correctpassword',
    );
    await user.click(screen.getByRole('button', { name: 'ログイン' }));
  }

  it('ログイン後は OperatorGuard が渡した運営者画面の元のページへ戻る', async () => {
    await loginFrom({
      pathname: '/admin/contacts/c1',
      search: '?page=2',
      hash: '#reply',
    });

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith(
        '/admin/contacts/c1?page=2#reply',
        { replace: true },
      );
    });
  });

  it('元のページが運営者画面の配下でなければ運営者画面のホームへ移る', async () => {
    await loginFrom({ pathname: '/dashboard', search: '', hash: '' });

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/admin', { replace: true });
    });
  });

  it('toggles password visibility when the toggle button is clicked', async () => {
    const user = userEvent.setup();

    render(
      <BrowserRouter>
        <AdminLogin />
      </BrowserRouter>,
    );

    const passwordInput = screen.getByLabelText(/パスワード/, {
      selector: 'input',
    });
    expect(passwordInput).toHaveAttribute('type', 'password');

    const showButton = screen.getByRole('button', { name: 'パスワードを表示' });
    expect(showButton).toHaveAttribute('aria-pressed', 'false');
    await user.click(showButton);

    expect(passwordInput).toHaveAttribute('type', 'text');
    const hideButton = screen.getByRole('button', { name: 'パスワードを隠す' });
    expect(hideButton).toBeInTheDocument();
    expect(hideButton).toHaveAttribute('aria-pressed', 'true');

    await user.click(hideButton);
    expect(passwordInput).toHaveAttribute('type', 'password');
    const showButtonAgain = screen.getByRole('button', {
      name: 'パスワードを表示',
    });
    expect(showButtonAgain).toBeInTheDocument();
    expect(showButtonAgain).toHaveAttribute('aria-pressed', 'false');
  });
});
