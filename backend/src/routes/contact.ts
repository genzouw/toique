import { z } from 'zod';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import db from '../db.js';
import {
  CONTACT_CATEGORIES,
  contacts,
  tenantMembers,
  tenants,
} from '../schema.js';
import { auth } from '../auth/better-auth.js';
import { notifyContact } from '../lib/notify-contact.js';
import { clientIp } from '../lib/client-ip.js';
import { createRateLimiter } from '../lib/rate-limiter.js';

const categoryBody = z.enum(CONTACT_CATEGORIES);

// ------------------------------------
// 簡易レート制限 (プロセスメモリ内)
// ------------------------------------
// 同一IPから、インスタンスごとに 1 時間に 5 件までに制限。
// 実装とその不変条件は lib/rate-limiter.ts を参照。
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

const rateLimiter = createRateLimiter({
  name: 'contact',
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: 5,
  maxBuckets: 10000, // メモリ使用量を制限し OOM DoS を防止
  sweepIntervalMs: RATE_LIMIT_WINDOW_MS,
});

// メソッドチェーンで定義する。frontend と共有する型（src/rpc-types.ts）を導くため。
const app = new Hono()
  /**
   * 公開問い合わせ送信
   * POST /api/v1/contact
   */
  .post('/', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) return c.text('Invalid JSON', 400);

    // ハニーポット: 人間が触らない hidden フィールドが埋まっていたら成功レスポンスを返しつつ破棄
    if (typeof body.website === 'string' && body.website.length > 0) {
      return c.json({ ok: true });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const parsedCategory = categoryBody.safeParse(
      typeof body.category === 'string' ? body.category.trim() : '',
    );
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const content = typeof body.body === 'string' ? body.body.trim() : '';
    const url = typeof body.url === 'string' ? body.url.trim() : '';

    if (!name || name.length > 100) return c.text('name is invalid', 400);
    if (
      !email ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 200
    )
      return c.text('email is invalid', 400);
    if (!parsedCategory.success) return c.text('category is invalid', 400);
    const category = parsedCategory.data;
    if (!subject || subject.length > 200)
      return c.text('subject is invalid', 400);
    if (!content || content.length > 5000)
      return c.text('body is invalid', 400);
    if (url && url.length > 500) return c.text('url is invalid', 400);

    const ip = clientIp(c.req.raw.headers);
    if (rateLimiter.consume(ip)) {
      return c.text('Too Many Requests', 429);
    }

    // ログイン状態なら紐付け (任意)
    let userId: string | null = null;
    let tenantId: string | null = null;
    try {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (session?.user) {
        userId = session.user.id;
        const [member] = await db
          .select({ tenantId: tenantMembers.tenantId })
          .from(tenantMembers)
          .where(eq(tenantMembers.userId, session.user.id))
          .limit(1);
        if (member) tenantId = member.tenantId;
      }
    } catch {
      // セッション取得失敗は無視して未ログイン扱い
    }

    const userAgent = c.req.header('user-agent') ?? null;

    const [inserted] = await db
      .insert(contacts)
      .values({
        userId,
        tenantId,
        name,
        email,
        category,
        subject,
        body: content,
        url: url || null,
        userAgent,
        ipAddress: ip === 'unknown' ? null : ip,
      })
      .returning({ id: contacts.id });
    if (!inserted) throw new Error('Contact insert returned no row');

    // テナント名解決 (通知メール用)
    let tenantName: string | null = null;
    if (tenantId) {
      const [t] = await db
        .select({ name: tenants.name })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      tenantName = t?.name ?? null;
    }

    // Cloud Run のリクエストベースの課金では、応答の後は CPU が割り当てられないため、送信の完了を待ってから応答する。
    // 通知は best-effort で、失敗と時間切れは notifyContact がログに残すだけにして成功を返す。
    await notifyContact({
      id: inserted.id,
      name,
      email,
      category,
      subject,
      body: content,
      url: url || null,
      tenantName,
    });

    return c.json({ ok: true, id: inserted.id });
  });

export default app;
export type ContactRoute = typeof app;
