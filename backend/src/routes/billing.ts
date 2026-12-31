import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import db from '../db.js';
import { tenants } from '../schema.js';
import { stripe, STRIPE_PRO_PRICE_ID } from '../lib/stripe.js';
import { frontendUrl } from '../lib/frontend-origin.js';

/** Stripe Customer Portal セッションを作成して URL を返す */
async function createPortalUrl(customerId: string) {
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${frontendUrl}/dashboard`,
  });
  return session.url;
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

    // Stripe Customer を取得または作成
    const [t] = await db
      .select({
        stripeCustomerId: tenants.stripeCustomerId,
        stripeSubscriptionId: tenants.stripeSubscriptionId,
      })
      .from(tenants)
      .where(eq(tenants.id, tenant.id))
      .limit(1);

    let customerId = t?.stripeCustomerId;

    // 未払い (unpaid) で free に戻したテナントには契約が残る。
    // 終了していない契約があるうちは二重契約を防ぐため、支払いを再開できるポータルへ案内する。
    if (customerId && t?.stripeSubscriptionId) {
      const { status } = await stripe.subscriptions.retrieve(
        t.stripeSubscriptionId,
      );
      if (status !== 'canceled' && status !== 'incomplete_expired') {
        return c.json({ url: await createPortalUrl(customerId) });
      }
    }

    if (!customerId) {
      const authUser = c.get('authUser');
      const customer = await stripe.customers.create({
        email: authUser.email,
        metadata: { tenantId: tenant.id },
      });
      customerId = customer.id;
      await db
        .update(tenants)
        .set({ stripeCustomerId: customerId })
        .where(eq(tenants.id, tenant.id));
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: STRIPE_PRO_PRICE_ID, quantity: 1 }],
      success_url: `${frontendUrl}/dashboard?upgraded=1`,
      cancel_url: `${frontendUrl}/pricing`,
      metadata: { tenantId: tenant.id },
    });

    return c.json({ url: session.url });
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
