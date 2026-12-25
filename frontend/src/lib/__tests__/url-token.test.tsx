import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import { initGA } from '../ga';
import { hideUrlToken, readHiddenToken } from '../url-token';

const MARKER = 'MARKERTOKEN';

describe('URL のトークンを GA に渡さない', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_GA_TRACKING_ID', 'G-TEST');
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({}))),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
    window.dataLayer = [];
    document.head.querySelectorAll('script').forEach((s) => s.remove());
  });

  it.each([
    ['/verify-email', 'メールアドレスの確認が完了しました'],
    ['/reset-password', '新しいパスワードの設定'],
  ])(
    '%s は gtag に渡す値にトークンを含めず、画面はトークンを使える',
    async (path, text) => {
      window.history.replaceState(
        null,
        '',
        `${path}?token=${MARKER}&utm_source=mail`,
      );

      hideUrlToken();
      initGA();
      render(<App />);

      expect(
        await screen.findByText(text, { exact: false }),
      ).toBeInTheDocument();
      expect(window.location.href).not.toContain(MARKER);
      expect(window.location.search).toBe('?utm_source=mail');
      const sent = JSON.stringify(window.dataLayer);
      expect(sent).toContain(`${path}?utm_source=mail`);
      expect(sent).not.toContain(MARKER);
    },
  );

  it('再読み込みしても、移したトークンを読める', () => {
    window.history.replaceState(null, '', `/verify-email?token=${MARKER}`);

    hideUrlToken();
    // 再読み込み後の起動処理。URL にトークンが無いので history.state を変えない。
    hideUrlToken();

    expect(readHiddenToken()).toBe(MARKER);
  });

  it('トークンが無ければ null を返す', () => {
    hideUrlToken();

    expect(readHiddenToken()).toBeNull();
  });
});
