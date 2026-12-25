import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveCanonicalUrl } from './lib/canonical-host';
import { initGA } from './lib/ga';
import { hideUrlToken } from './lib/url-token';

vi.mock('./lib/canonical-host', () => ({
  resolveCanonicalUrl: vi.fn(),
}));

vi.mock('./lib/ga', () => ({
  initGA: vi.fn(),
}));

vi.mock('./lib/url-token', () => ({
  hideUrlToken: vi.fn(),
}));

vi.mock('./App', () => ({
  default: () => null,
}));

vi.mock('react-dom/client', () => ({
  createRoot: () => ({ render: vi.fn() }),
}));

describe('main の起動処理', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('既定ドメインで開いたときは正規ドメインへ移る', async () => {
    vi.mocked(resolveCanonicalUrl).mockReturnValue('https://toique.example/');
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });

    await import('./main');

    expect(replace).toHaveBeenCalledWith('https://toique.example/');
  });

  it('GA を読み込む前に URL のトークンを隠す', async () => {
    vi.resetModules();
    vi.mocked(resolveCanonicalUrl).mockReturnValue(null);

    await import('./main');

    expect(hideUrlToken).toHaveBeenCalledBefore(vi.mocked(initGA));
  });
});
