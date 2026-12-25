import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { AuthLayout } from '../components/AuthLayout';
import SEOMetadata from '../components/SEOMetadata';
import { API_BASE_URL } from '../lib/api-base-url';
import { readHiddenToken } from '../lib/url-token';

type Status = 'pending' | 'success' | 'error';

function formatError(code: string): string {
  switch (code) {
    case 'INVALID_TOKEN':
      return '確認用リンクが無効です。再度メール送信をお試しください。';
    case 'TOKEN_EXPIRED':
      return '確認用リンクの有効期限が切れています。再度メール送信をお試しください。';
    default:
      return `メールアドレスの確認に失敗しました (${code})`;
  }
}

async function readErrorCode(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  if (
    typeof body === 'object' &&
    body !== null &&
    'code' in body &&
    typeof body.code === 'string'
  ) {
    return body.code;
  }
  return `HTTP ${res.status}`;
}

/** 検証に成功したら null、失敗したら利用者に見せる文言を返す。 */
async function verifyEmail(token: string): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/v1/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ token }),
    });
    return res.ok ? null : formatError(await readErrorCode(res));
  } catch {
    return '通信に失敗しました。時間をおいて、このページを再読み込みしてください。';
  }
}

/**
 * メール本文の確認用リンク (`/verify-email?token=...`) の遷移先。
 *
 * トークンは API の URL に載せず、POST の本文で送る。URL に載せると、backend のリクエストログに残る。
 */
export default function VerifyEmail() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? readHiddenToken();

  // どのトークンの結果かを持ち、URL のトークンが変わったら確認中に戻す。
  const [result, setResult] = useState<{
    token: string;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!token) return;
    let ignore = false;
    void verifyEmail(token).then((error) => {
      if (!ignore) setResult({ token, error });
    });
    return () => {
      ignore = true;
    };
  }, [token]);

  const settled = result !== null && result.token === token ? result : null;
  const errorMessage: string | null = token
    ? (settled?.error ?? null)
    : '確認用トークンが見つかりません。';
  const status: Status =
    errorMessage !== null ? 'error' : settled ? 'success' : 'pending';

  return (
    <AuthLayout title="メールアドレスの確認">
      <SEOMetadata
        title="メールアドレスの確認 | Toique"
        description="メールアドレスの確認"
      />
      {status === 'pending' && (
        <div className="text-sm text-slate-700">確認中…</div>
      )}
      {status === 'success' && (
        <div className="space-y-4">
          <div className="text-sm text-slate-700">
            メールアドレスの確認が完了しました。ログインしてサービスをご利用ください。
          </div>
          <Link
            to="/login"
            className="block w-full text-center px-4 py-2 bg-slate-900 text-white rounded-md text-sm"
          >
            ログインへ
          </Link>
        </div>
      )}
      {status === 'error' && (
        <div className="space-y-4">
          <div className="text-sm text-red-600">{errorMessage}</div>
          <Link
            to="/signup"
            className="block w-full text-center px-4 py-2 bg-slate-900 text-white rounded-md text-sm"
          >
            新規登録ページへ
          </Link>
        </div>
      )}
    </AuthLayout>
  );
}
