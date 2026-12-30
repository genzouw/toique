import type { ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';

/**
 * children の描画中に例外が起きたとき、画面を消さずに再読み込みの案内を出す。
 * resetKey が変わると案内を消し、children を描画し直す。
 */
export default function RenderErrorBoundary({
  resetKey,
  children,
}: {
  resetKey?: string;
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      FallbackComponent={RenderErrorFallback}
      resetKeys={[resetKey]}
    >
      {children}
    </ErrorBoundary>
  );
}

function RenderErrorFallback() {
  return (
    <div
      role="alert"
      data-testid="render-error-fallback"
      className="p-8 text-center text-sm text-slate-700"
    >
      <p>
        画面の表示中に問題が起きました。ブラウザの翻訳機能を使っている場合は、翻訳を解除してから再読み込みしてください。
      </p>
      <button
        onClick={() => window.location.reload()}
        className="mt-4 px-3 py-2 border border-slate-300 rounded-md hover:bg-slate-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
      >
        再読み込み
      </button>
      <a
        href="/"
        className="mt-4 ml-3 inline-block px-3 py-2 underline rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
      >
        トップページへ戻る
      </a>
    </div>
  );
}
