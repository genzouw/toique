import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import db from '../../db.js';
import { tenants } from '../../schema.js';
import { stripe } from '../../lib/stripe.js';
import { logger } from '../../lib/logger.js';
import type Stripe from 'stripe';

const app = new Hono();

/** サブスクリプションの status に対応するテナントの更新内容。変えない status は undefined */
function billingChangeFor(status: Stripe.Subscription.Status) {
  switch (status) {
    case 'active':
      return { plan: 'pro' };
    case 'unpaid':
      // 支払いの回復イベントからテナントを特定できるよう、stripeSubscriptionId は残す
      return { plan: 'free' };
    case 'canceled':
      return { plan: 'free', stripeSubscriptionId: null };
    default:
      return undefined;
  }
}

/**
 * POST /webhooks/stripe
 * Stripe Webhook イベントを処理
 */
app.post('/', async (c) => {
  const sig = c.req.header('stripe-signature');
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!sig || !webhookSecret) {
    return c.text('Missing signature or webhook secret', 400);
  }

  const rawBody = await c.req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      rawBody,
      sig,
      webhookSecret,
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.warn('Stripe webhook signature verification failed:', errorMessage);
    return c.text('Invalid signature', 400);
  }

  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object as Stripe.Checkout.Session;
      const tenantId = session.metadata?.tenantId;
      if (tenantId && session.subscription) {
        await db
          .update(tenants)
          .set({
            plan: 'pro',
            stripeSubscriptionId: session.subscription as string,
          })
          .where(eq(tenants.id, tenantId));
        logger.info(`Tenant ${tenantId} upgraded to pro`);
      }
      break;
    }

    case 'customer.subscription.deleted': {
      const subscription = event.data.object as Stripe.Subscription;
      // サブスクリプション解約 → free に戻す
      const [t] = await db
        .select({ id: tenants.id })
        .from(tenants)
        .where(eq(tenants.stripeSubscriptionId, subscription.id))
        .limit(1);
      if (t) {
        await db
          .update(tenants)
          .set({
            plan: 'free',
            stripeSubscriptionId: null,
          })
          .where(eq(tenants.id, t.id));
        logger.info(`Tenant ${t.id} downgraded to free`);
      }
      break;
    }

    case 'customer.subscription.updated': {
      const subscription = event.data.object as Stripe.Subscription;
      // past_due は支払いを再試行している間の猶予として、プランを変えない。
      // 再試行が尽きた unpaid は free に戻し、支払いが回復して active になったら pro に戻す。
      const matches = eq(tenants.stripeSubscriptionId, subscription.id);
      let status = subscription.status;
      if (status === 'active' || status === 'unpaid') {
        const [t] = await db
          .select({ id: tenants.id })
          .from(tenants)
          .where(matches)
          .limit(1);
        if (!t) break;
        // Stripe はイベントの配信順を保証しないため、現在の status を取り直す。
        // 取得に失敗した場合は 500 を返し、Stripe の再送に任せる。
        status = (await stripe.subscriptions.retrieve(subscription.id)).status;
      }
      const change = billingChangeFor(status);
      if (change) {
        const [t] = await db
          .update(tenants)
          .set(change)
          .where(matches)
          .returning({ id: tenants.id });
        if (t) {
          logger.info(
            `Tenant ${t.id} plan set to ${change.plan} (subscription ${status})`,
          );
        }
      }
      break;
    }
  }

  return c.json({ received: true });
});

export default app;
