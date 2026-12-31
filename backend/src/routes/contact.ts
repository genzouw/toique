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

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 200;
}

function isWithin(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max;
}

function parseContactInput(body: Record<string, unknown>) {
  const name = trimmedString(body.name);
  const email = trimmedString(body.email);
  const category = categoryBody.safeParse(trimmedString(body.category));
  const subject = trimmedString(body.subject);
  const content = trimmedString(body.body);
  const url = trimmedString(body.url);

  if (!isWithin(name, 100)) return { error: 'name is invalid' };
  if (!isValidEmail(email)) return { error: 'email is invalid' };
  if (!category.success) return { error: 'category is invalid' };
  if (!isWithin(subject, 200)) return { error: 'subject is invalid' };
  if (!isWithin(content, 5000)) return { error: 'body is invalid' };
  if (url.length > 500) return { error: 'url is invalid' };

  return {
    input: {
      name,
      email,
      category: category.data,
      subject,
      content,
      url: url || null,
    },
  };
}

// ログイン状態なら紐付け (任意)
async function resolveSubmitter(headers: Headers) {
  let userId: string | null = null;
  let tenantId: string | null = null;
  try {
    const session = await auth.api.getSession({ headers });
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
  return { userId, tenantId };
}

// テナント名解決 (通知メール用)
async function findTenantName(tenantId: string | null) {
  if (!tenantId) return null;
  const [t] = await db
    .select({ name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  return t?.name ?? null;
}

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

    const parsed = parseContactInput(body);
    if (!parsed.input) return c.text(parsed.error, 400);
    const { name, email, category, subject, content, url } = parsed.input;

    const ip = clientIp(c.req.raw.headers);
    if (rateLimiter.consume(ip)) {
      return c.text('Too Many Requests', 429);
    }

    const { userId, tenantId } = await resolveSubmitter(c.req.raw.headers);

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
        url,
        userAgent,
        ipAddress: ip === 'unknown' ? null : ip,
      })
      .returning({ id: contacts.id });
    if (!inserted) throw new Error('Contact insert returned no row');

    const tenantName = await findTenantName(tenantId);

    // Cloud Run のリクエストベースの課金では、応答の後は CPU が割り当てられないため、送信の完了を待ってから応答する。
    // 通知は best-effort で、失敗と時間切れは notifyContact がログに残すだけにして成功を返す。
    await notifyContact({
      id: inserted.id,
      name,
      email,
      category,
      subject,
      body: content,
      url,
      tenantName,
    });

    return c.json({ ok: true, id: inserted.id });
  });

export default app;
export type ContactRoute = typeof app;
