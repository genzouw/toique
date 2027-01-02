import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import db from '../db.js';
import { tenants } from '../schema.js';
import {
  isTerminated,
  LOCKED_REQUEST_OPTIONS,
  stripe,
  STRIPE_PRO_PRICE_ID,
} from '../lib/stripe.js';
import { frontendUrl } from '../lib/frontend-origin.js';

/** Stripe Customer Portal セッションを作成して URL を返す */
async function createPortalUrl(customerId: string) {
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${frontendUrl}/dashboard`,
  });
  return session.url;
}

/** 行ロックを待たずに諦めたときの PostgreSQL のエラー (lock_not_available) か */
function isLockNotAvailable(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  return (cause as { code?: unknown } | undefined)?.code === '55P03';
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * 同じテナントの申し込みが重なっても、Customer と有効な Checkout を 1 つに保つため、テナントの行をロックする。
 * 待つ側も DB 接続を占有するため、取れなければ待たずに失敗させる。
 * FOR UPDATE はテナントを外部キーで参照する行の追加も待たせるため使わない
 */
async function lockTenant(tx: Transaction, tenantId: string) {
  const [t] = await tx
    .select({ stripeCustomerId: tenants.stripeCustomerId })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1)
    .for('no key update', { noWait: true });
  if (!t) throw new Error('Tenant not found');
  return t;
}

/** テナントの Stripe Customer の ID を返す。無ければ作って保存する */
async function ensureCustomer(tenantId: string, email: string) {
  return db.transaction(async (tx) => {
    const t = await lockTenant(tx, tenantId);
    if (t.stripeCustomerId) return t.stripeCustomerId;

    const customer = await stripe.customers.create(
      { email, metadata: { tenantId } },
      LOCKED_REQUEST_OPTIONS,
    );
    await tx
      .update(tenants)
      .set({ stripeCustomerId: customer.id })
      .where(eq(tenants.id, tenantId));
    return customer.id;
  });
}

/**
 * 開いている Checkout を失効させてから、新しい Checkout を作り、URL を返す。
 * 終了していない契約があれば作らず、null を返す
 */
async function openCheckout(tenantId: string, customerId: string) {
  return db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);

    // 先に開いた Checkout を失効させてから契約を調べる。逆の順では、調べた後に支払いが完了し得る。
    const open = await stripe.checkout.sessions.list(
      { customer: customerId, status: 'open', limit: 100 },
      LOCKED_REQUEST_OPTIONS,
    );
    const expirations = await Promise.allSettled(
      open.data.map(({ id }) =>
        stripe.checkout.sessions.expire(id, undefined, LOCKED_REQUEST_OPTIONS),
      ),
    );

    // Webhook が未着の契約も見つけるため、DB の ID ではなく Customer の契約を調べる。
    const subscriptions = await stripe.subscriptions.list(
      { customer: customerId, limit: 100 },
      LOCKED_REQUEST_OPTIONS,
    );
    if (subscriptions.data.some(({ status }) => !isTerminated(status))) {
      return null;
    }

    // 失効できなかった Checkout が残っている間は、新しい Checkout を作らない。
    const failed = expirations.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;

    const session = await stripe.checkout.sessions.create(
      {
        customer: customerId,
        mode: 'subscription',
        line_items: [{ price: STRIPE_PRO_PRICE_ID, quantity: 1 }],
        success_url: `${frontendUrl}/dashboard?upgraded=1`,
        cancel_url: `${frontendUrl}/pricing`,
        metadata: { tenantId },
      },
      LOCKED_REQUEST_OPTIONS,
    );
    return session.url;
  });
}

// メソッドチェーンで定義する。frontend と共有する型（src/rpc-types.ts）を導くため。
const app = new Hono()
  /**
   * POST /api/v1/billing/checkout
   * Stripe Checkout セッションを作成して URL を返す。
   * 終了していない契約が残るテナントには、Customer Portal の URL を返す
   */
  .post('/checkout', async (c) => {
    const tenant = c.get('tenant');

    // 既にProプランの場合
    if (tenant.plan === 'pro') {
      return c.json({ error: '既に Pro プランです' }, 400);
    }

    try {
      // Customer の ID は先にコミットする。後続の Stripe の呼び出しが失敗しても、
      // やり直しで Customer が増えないようにする。
      const customerId = await ensureCustomer(
        tenant.id,
        c.get('authUser').email,
      );
      const checkoutUrl = await openCheckout(tenant.id, customerId);
      // 契約が残っていれば、支払いや解約ができるポータルへ案内する
      return c.json({
        url: checkoutUrl ?? (await createPortalUrl(customerId)),
      });
    } catch (error) {
      if (!isLockNotAvailable(error)) throw error;
      return c.json(
        { error: '申し込みを処理中です。少し待ってからやり直してください' },
        409,
      );
    }
  })

  /**
   * POST /api/v1/billing/portal
   * Stripe Customer Portal セッションを作成 (プラン管理・解約)
   */
  .post('/portal', async (c) => {
    const tenant = c.get('tenant');

    const [t] = await db
      .select({ stripeCustomerId: tenants.stripeCustomerId })
      .from(tenants)
      .where(eq(tenants.id, tenant.id))
      .limit(1);

    if (!t?.stripeCustomerId) {
      return c.json({ error: 'サブスクリプションが見つかりません' }, 400);
    }

    return c.json({ url: await createPortalUrl(t.stripeCustomerId) });
  });

export default app;
export type BillingRoute = typeof app;
