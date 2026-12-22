import { beforeEach, describe, expect, it } from 'vitest';
import { clearAdminAuth, getAdminAuth, setAdminAuth } from '../admin-auth';

describe('admin-auth', () => {
  beforeEach(() => {
    clearAdminAuth();
    window.localStorage.clear();
    window.sessionStorage.clear();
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
});
