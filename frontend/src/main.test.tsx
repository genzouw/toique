import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCanonicalUrl } from './lib/canonical-host';

vi.mock('./lib/canonical-host', () => ({
  resolveCanonicalUrl: vi.fn(),
}));

vi.mock('./lib/ga', () => ({
  initGA: vi.fn(),
}));

vi.mock('./App', () => ({
  default: () => null,
}));

vi.mock('react-dom/client', () => ({
  createRoot: () => ({ render: vi.fn() }),
}));

describe('main の起動処理', () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    window.localStorage.setItem('adminAuth', 'bGVnYWN5');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('正規ドメインへ移る前に、このオリジンに残った以前の資格情報を消す', async () => {
    vi.mocked(resolveCanonicalUrl).mockReturnValue('https://toique.example/');
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });

    await import('./main');

    expect(replace).toHaveBeenCalledWith('https://toique.example/');
    expect(window.localStorage.getItem('adminAuth')).toBeNull();
  });

  it('正規ドメインで開いたときも以前の資格情報を消す', async () => {
    vi.mocked(resolveCanonicalUrl).mockReturnValue(null);

    await import('./main');

    expect(window.localStorage.getItem('adminAuth')).toBeNull();
  });
});
