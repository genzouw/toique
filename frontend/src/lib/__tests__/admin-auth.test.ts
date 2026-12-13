import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAdminAuth,
  getAdminAuth,
  removeLegacyAdminAuth,
  setAdminAuth,
} from '../admin-auth';

describe('admin-auth', () => {
  beforeEach(() => {
    clearAdminAuth();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('保持した資格情報を返し、clear で消す', () => {
    expect(getAdminAuth()).toBeNull();

    setAdminAuth('dG9rZW4=');
    expect(getAdminAuth()).toBe('dG9rZW4=');

    clearAdminAuth();
    expect(getAdminAuth()).toBeNull();
  });

  it('資格情報をブラウザのストレージに書かない', () => {
    setAdminAuth('dG9rZW4=');

    expect(window.localStorage).toHaveLength(0);
    expect(window.sessionStorage).toHaveLength(0);
  });

  it('以前の実装が localStorage に残した資格情報だけを消す', () => {
    window.localStorage.setItem('adminAuth', 'bGVnYWN5');
    window.localStorage.setItem('other', 'keep');

    removeLegacyAdminAuth();

    expect(window.localStorage.getItem('adminAuth')).toBeNull();
    expect(window.localStorage.getItem('other')).toBe('keep');
  });

  it('localStorage にアクセスできなくても例外を投げない', () => {
    vi.spyOn(window.localStorage, 'removeItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });

    expect(() => removeLegacyAdminAuth()).not.toThrow();
  });
});
