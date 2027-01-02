import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import db from '../../db.js';
import { tenants } from '../../schema.js';
import {
  isTerminated,
  LOCKED_REQUEST_OPTIONS,
  stripe,
} from '../../lib/stripe.js';
import { logger } from '../../lib/logger.js';
import type Stripe from 'stripe';

const app = new Hono();

/** サブスクリプションの status に対応するテナントの更新内容。変えない status は undefined */
function billingChangeFor(
  status: Stripe.Subscription.Status,
): Partial<typeof tenants.$inferInsert> | undefined {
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

/** 終了した契約の status。checkout.session.completed の再送で pro に戻さない */
const ENDED_STATUSES: Stripe.Subscription.Status[] = [
  'canceled',
  'unpaid',
  'incomplete_expired',
];

/**
 * 保存先を上書きされた契約が終了していなければ、二重請求としてエラーログに残す。
 * どちらの契約を残すかと返金の要否は人が判断するため、自動では解約しない
 */
async function reportDuplicateSubscription(ids: {
  tenantId: string;
  previousSubscriptionId: string;
  subscriptionId: string;
}) {
  try {
    const { status } = await stripe.subscriptions.retrieve(
      ids.previousSubscriptionId,
      undefined,
      { timeout: 5000 },
    );
    // 解約の Webhook が遅れただけの再契約では、前の契約は終了している
    if (isTerminated(status)) return;
    logger.error('[stripe-webhook] duplicate subscription', {
      operation: 'stripe-webhook/duplicate-subscription',
      previousStatus: status,
      ...ids,
    });
  } catch (err) {
    // 契約の反映は済んでいるため、確認の失敗で Webhook を失敗させない
    logger.error('[stripe-webhook] duplicate subscription check failed', {
      operation: 'stripe-webhook/duplicate-subscription-check',
      err,
      ...ids,
    });
  }
}

/** checkout.session.completed を受けてテナントを pro にする */
async function applyCheckoutCompleted(session: Stripe.Checkout.Session) {
  const tenantId = session.metadata?.tenantId;
  if (!tenantId || !session.subscription) return;
  const subscriptionId =
    typeof session.subscription === 'string'
      ? session.subscription
      : session.subscription.id;
  const upgraded = await db.transaction(async (tx) => {
    // customer.subscription.updated と同じく、テナントの行をロックして
    // status の取得から更新までを直列化する。
    const [t] = await tx
      .select({ previousSubscriptionId: tenants.stripeSubscriptionId })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1)
      .for('no key update');
    if (!t) return undefined;
    // 解約後に再送されたイベントで pro に戻さないよう、現在の status を取得する。
    // 取得に失敗した場合は 500 を返し、Stripe の再送に任せる。
    const { status } = await stripe.subscriptions.retrieve(
      subscriptionId,
      undefined,
      LOCKED_REQUEST_OPTIONS,
    );
    if (ENDED_STATUSES.includes(status)) return undefined;
    await tx
      .update(tenants)
      .set({ plan: 'pro', stripeSubscriptionId: subscriptionId })
      .where(eq(tenants.id, tenantId));
    return t;
  });
  if (!upgraded) {
    logger.info(
      `Tenant ${tenantId} not upgraded: tenant missing or subscription ${subscriptionId} ended`,
    );
    return;
  }
  logger.info(`Tenant ${tenantId} upgraded to pro`);
  const { previousSubscriptionId } = upgraded;
  if (previousSubscriptionId && previousSubscriptionId !== subscriptionId) {
    await reportDuplicateSubscription({
      tenantId,
      previousSubscriptionId,
      subscriptionId,
    });
  }
}

/** customer.subscription.updated の status をテナントのプランに反映する */
async function applySubscriptionUpdate(subscription: Stripe.Subscription) {
  // past_due は支払いを再試行している間の猶予として、プランを変えない。
  // 再試行が尽きた unpaid は free に戻し、支払いが回復して active になったら pro に戻す。
  const matches = eq(tenants.stripeSubscriptionId, subscription.id);
  const applied = await db.transaction(async (tx) => {
    let status = subscription.status;
    if (status === 'active' || status === 'unpaid') {
      // 同じ契約の処理が重なると、先に取得した古い status が後から書き込まれる。
      // テナントの行をロックして、status の取得から更新までを直列化する。
      // FOR UPDATE はテナントを外部キーで参照する行の追加も待たせるため使わない。
      const [t] = await tx
        .select({ id: tenants.id })
        .from(tenants)
        .where(matches)
        .limit(1)
        .for('no key update');
      if (!t) return undefined;
      // Stripe はイベントの配信順を保証しないため、現在の status を取り直す。
      // 取得に失敗した場合は 500 を返し、Stripe の再送に任せる。
      status = (
        await stripe.subscriptions.retrieve(
          subscription.id,
          undefined,
          LOCKED_REQUEST_OPTIONS,
        )
      ).status;
    }
    const change = billingChangeFor(status);
    if (!change) return undefined;
    const [t] = await tx
      .update(tenants)
      .set(change)
      .where(matches)
      .returning({ id: tenants.id });
    return t && { tenantId: t.id, plan: change.plan, status };
  });
  if (applied) {
    logger.info(
      `Tenant ${applied.tenantId} plan set to ${applied.plan} (subscription ${applied.status})`,
    );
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
      await applyCheckoutCompleted(
        event.data.object as Stripe.Checkout.Session,
      );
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
      await applySubscriptionUpdate(event.data.object as Stripe.Subscription);
      break;
    }
  }

  return c.json({ received: true });
});

export default app;
