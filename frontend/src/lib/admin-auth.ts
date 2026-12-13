/**
 * 運営者画面の Basic 認証に使う資格情報（`ID:パスワード` の Base64）の保持先。
 *
 * 資格情報は運営者全員で共有する固定のパスワードを含むため、ブラウザのストレージ
 * （localStorage / sessionStorage）には書かず、このモジュールの変数にだけ持つ。
 * ページの再読み込みやタブを閉じる操作で消え、次に開いたときは再ログインが要る。
 */
let adminAuthToken: string | null = null;

/** 以前の実装が localStorage に資格情報を保存していたときのキー */
const LEGACY_STORAGE_KEY = 'adminAuth';

export function getAdminAuth(): string | null {
  return adminAuthToken;
}

export function setAdminAuth(token: string): void {
  adminAuthToken = token;
}

export function clearAdminAuth(): void {
  adminAuthToken = null;
}

/**
 * 以前の実装が localStorage に残した資格情報を消す。
 * ストレージにアクセスできない環境（プライバシー設定など）で例外が出ても、
 * アプリの表示は止めない。
 */
export function removeLegacyAdminAuth(): void {
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // 消せない環境では、そもそも以前の実装も保存できていない
  }
}
