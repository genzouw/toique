import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type Stripe from 'stripe';
import db from '../db.js';
import { tenants } from '../schema.js';

// lib/stripe.ts は読み込み時に STRIPE_SECRET_KEY を参照するため、import より前に設定する。
vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy'; // pragma: allowlist secret
});

const { stripe } = await import('../lib/stripe.js');
const { default: billingRoute } = await import('./billing.js');

const CHECKOUT_URL = 'https://checkout.example.test/session';
const PORTAL_URL = 'https://portal.example.test/session';

let tenantId: string;

function checkout() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('tenant', {
      id: tenantId,
      name: 'billing-checkout',
      plan: 'free',
      role: 'admin',
      unlimited: false,
    });
    c.set('authUser', {
      id: randomUUID(),
      email: 'dummy@example.com',
      name: 'Test',
    });
    await next();
  });
  app.route('/api/v1/billing', billingRoute);
  return app.request('/api/v1/billing/checkout', { method: 'POST' });
}

describe('POST /api/v1/billing/checkout', () => {
  beforeEach(async () => {
    const [t] = await db
      .insert(tenants)
      .values({
        name: 'billing-checkout',
        stripeCustomerId: `cus_${randomUUID()}`,
        stripeSubscriptionId: `sub_${randomUUID()}`,
      })
      .returning({ id: tenants.id });
    tenantId = t!.id;
    vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({
      url: CHECKOUT_URL,
    } as Stripe.Response<Stripe.Checkout.Session>);
    vi.spyOn(stripe.billingPortal.sessions, 'create').mockResolvedValue({
      url: PORTAL_URL,
    } as Stripe.Response<Stripe.BillingPortal.Session>);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it.each([
    ['unpaid', PORTAL_URL],
    ['active', PORTAL_URL],
    ['canceled', CHECKOUT_URL],
    ['incomplete_expired', CHECKOUT_URL],
  ] as const)(
    '残っている契約の status が %s なら %s を返す',
    async (status, url) => {
      vi.spyOn(stripe.subscriptions, 'retrieve').mockResolvedValue({
        status,
      } as Stripe.Response<Stripe.Subscription>);

      const res = await checkout();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ url });
      expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(
        url === CHECKOUT_URL ? 1 : 0,
      );
    },
  );

  it('契約が残っていなければ、照会せず Checkout の URL を返す', async () => {
    await db
      .update(tenants)
      .set({ stripeSubscriptionId: null })
      .where(eq(tenants.id, tenantId));
    const retrieve = vi.spyOn(stripe.subscriptions, 'retrieve');

    const res = await checkout();

    expect(await res.json()).toEqual({ url: CHECKOUT_URL });
    expect(retrieve).not.toHaveBeenCalled();
  });
});
