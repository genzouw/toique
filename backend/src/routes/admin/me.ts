import { Hono } from 'hono';

// メソッドチェーンで定義する。frontend と共有する型（src/rpc-types.ts）を導くため。
const app = new Hono()
  /**
   * GET /api/v1/admin/me
   * requireOperator で守られているため、到達時点で運営者確定。
   * フロントは 200 が返れば運営者、401 なら非運営者 と判定する。
   */
  .get('/', (c) => {
    return c.json({ ok: true });
  });

export default app;
export type AdminMeRoute = typeof app;
