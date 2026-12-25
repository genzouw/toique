// メールのリンク (`?token=...`) で渡るトークンを、アドレスバーの URL から history.state へ移す。
// gtag.js はページの URL と遷移元の URL を自動で送るため、gtag に渡す値を直すだけでは
// トークンが Google Analytics に届く。history.state は再読み込みしても残る。

const STATE_KEY = 'urlToken';

/** gtag.js を読み込む前に呼ぶ。 */
export function hideUrlToken(): void {
  const url = new URL(window.location.href);
  const token = url.searchParams.get('token');
  if (token === null) return;

  url.searchParams.delete('token');
  window.history.replaceState(
    { ...window.history.state, [STATE_KEY]: token },
    '',
    url,
  );
}

/** 現在の履歴に移したトークンを返す。無ければ null。 */
export function readHiddenToken(): string | null {
  const state = window.history.state as { [STATE_KEY]?: unknown } | null;
  const token = state?.[STATE_KEY];
  return typeof token === 'string' ? token : null;
}
