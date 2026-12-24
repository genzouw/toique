import type { MiddlewareHandler } from 'hono';

// better-auth の GET /reset-password/:token は、トークンをパスの末尾に持つ
const PATH_TOKEN_PREFIXES = ['/api/auth/reset-password/'] as const;

// アクセスログに残すパスを返す。
// クエリ文字列は丸ごと捨てる。メール検証の `?token=...` のように、値に認証情報が入るため。
// パスにトークンを持つ経路は、トークンの部分を伏せる。
export function loggablePath(pathname: string): string {
  for (const prefix of PATH_TOKEN_PREFIXES) {
    if (pathname.startsWith(prefix)) return `${prefix}[REDACTED]`;
  }
  return pathname;
}

// hono/logger と同じ形式（`<-- METHOD path` / `--> METHOD path status elapsed`）で出力する。
// hono/logger はクエリ文字列を含むパスをそのまま出力するため、使わない。
export function accessLog(print: (line: string) => void): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method;
    // c.req.path は復号済みで、%0A が改行としてログに出る。符号化されたままのパスを使う
    const path = loggablePath(new URL(c.req.url).pathname);
    print(`<-- ${method} ${path}`);
    const start = Date.now();
    await next();
    print(`--> ${method} ${path} ${c.res.status} ${Date.now() - start}ms`);
  };
}
