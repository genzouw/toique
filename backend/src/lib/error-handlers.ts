import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import { loggablePath } from './access-log.js';
import { logger as appLogger } from './logger.js';

// 処理の名前には、ID ごとに変わるパスでなくルートのパターンを使う。
// better-auth の経路は 1 つのワイルドカードに載っているため、パターンでは処理を区別できず、パスを使う
function operationName(c: Context, path: string): string {
  const route = routePath(c, -1);
  return `${c.req.method} ${route === '/api/auth/*' ? path : route}`;
}

export function applyErrorHandlers(app: Hono): void {
  app.notFound((c) => {
    return c.json({ error: 'Not Found' }, 404);
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return err.getResponse();
    }
    const path = loggablePath(new URL(c.req.url).pathname);
    appLogger.error('Unhandled exception', {
      operation: operationName(c, path),
      method: c.req.method,
      path,
      err,
    });
    return c.json({ error: 'Internal Server Error' }, 500);
  });
}
