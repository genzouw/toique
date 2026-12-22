/**
 * 運営者画面の Basic 認証に使う資格情報（`ID:パスワード` の Base64）の保持先。
 *
 * 資格情報は運営者全員で共有する固定のパスワードを含むため、ブラウザのストレージ
 * （localStorage / sessionStorage）には書かず、このモジュールの変数にだけ持つ。
 * ページの再読み込みやタブを閉じる操作で消え、次に開いたときは再ログインが要る。
 */
let adminAuthToken: string | null = null;

export function getAdminAuth(): string | null {
  return adminAuthToken;
}

export function setAdminAuth(token: string): void {
  adminAuthToken = token;
}

export function clearAdminAuth(): void {
  adminAuthToken = null;
}
