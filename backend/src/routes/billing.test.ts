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

const PORTAL_URL = 'https://portal.example.test/session';
const LOCKED_REQUEST_OPTIONS = { timeout: 5000, maxNetworkRetries: 0 };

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

type FakeCheckout = { id: string; customer: string; status: string };
type FakeSubscription = { customer: string; status: string };

// Stripe 側に残る Checkout と契約。API の mock はここを読み書きする
let checkouts: FakeCheckout[];
let subscriptions: FakeSubscription[];

const checkoutUrl = (id: string) => `https://checkout.example.test/${id}`;
const openCheckouts = () => checkouts.filter((s) => s.status === 'open');

function mockStripe() {
  let created = 0;
  vi.spyOn(stripe.customers, 'create').mockImplementation(
    async () =>
      ({ id: `cus_${randomUUID()}` }) as Stripe.Response<Stripe.Customer>,
  );
  vi.spyOn(stripe.checkout.sessions, 'create').mockImplementation(
    async (params) => {
      created += 1;
      const id = `cs_${created}`;
      checkouts.push({ id, customer: params!.customer!, status: 'open' });
      return {
        id,
        url: checkoutUrl(id),
      } as Stripe.Response<Stripe.Checkout.Session>;
    },
  );
  vi.spyOn(stripe.checkout.sessions, 'list').mockImplementation(((
    params: Stripe.Checkout.SessionListParams,
  ) =>
    Promise.resolve({
      data: checkouts.filter(
        (s) => s.customer === params.customer && s.status === params.status,
      ),
    })) as unknown as typeof stripe.checkout.sessions.list);
  vi.spyOn(stripe.checkout.sessions, 'expire').mockImplementation(
    async (id) => {
      const target = checkouts.find((s) => s.id === id)!;
      target.status = 'expired';
      return target as unknown as Stripe.Response<Stripe.Checkout.Session>;
    },
  );
  // 本物と同じく、status を指定しなければ canceled の契約を返さない
  vi.spyOn(stripe.subscriptions, 'list').mockImplementation(((
    params: Stripe.SubscriptionListParams,
  ) =>
    Promise.resolve({
      data: subscriptions.filter(
        (s) => s.customer === params.customer && s.status !== 'canceled',
      ),
    })) as unknown as typeof stripe.subscriptions.list);
  vi.spyOn(stripe.billingPortal.sessions, 'create').mockResolvedValue({
    url: PORTAL_URL,
  } as Stripe.Response<Stripe.BillingPortal.Session>);
}

async function setBilling(values: Partial<typeof tenants.$inferInsert>) {
  await db.update(tenants).set(values).where(eq(tenants.id, tenantId));
}

async function savedCustomerId() {
  const [t] = await db
    .select({ stripeCustomerId: tenants.stripeCustomerId })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return t!.stripeCustomerId;
}

describe('POST /api/v1/billing/checkout', () => {
  let customerId: string;

  beforeEach(async () => {
    checkouts = [];
    subscriptions = [];
    customerId = `cus_${randomUUID()}`;
    const [t] = await db
      .insert(tenants)
      .values({ name: 'billing-checkout', stripeCustomerId: customerId })
      .returning({ id: tenants.id });
    tenantId = t!.id;
    mockStripe();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it.each([
    'active',
    'trialing',
    'past_due',
    'unpaid',
    'paused',
    'incomplete',
  ] as const)(
    '残っている契約の status が %s なら、Checkout を作らずポータルの URL を返す',
    async (status) => {
      // stripe_subscription_id は空のまま。Webhook が未着の契約も見つける
      subscriptions.push({ customer: customerId, status });

      const res = await checkout();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ url: PORTAL_URL });
      expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: customerId }),
      );
      expect(checkouts).toEqual([]);
    },
  );

  it.each(['canceled', 'incomplete_expired'] as const)(
    '契約の status が %s なら、DB に契約の ID が残っていても Checkout の URL を返す',
    async (status) => {
      await setBilling({ stripeSubscriptionId: `sub_${randomUUID()}` });
      subscriptions.push({ customer: customerId, status });

      const res = await checkout();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ url: checkoutUrl('cs_1') });
    },
  );

  it('他の Customer の契約と Checkout には影響されず、変更もしない', async () => {
    const other = `cus_${randomUUID()}`;
    subscriptions.push({ customer: other, status: 'active' });
    checkouts.push({ id: 'cs_other', customer: other, status: 'open' });

    const res = await checkout();

    expect(await res.json()).toEqual({ url: checkoutUrl('cs_1') });
    expect(openCheckouts().map((s) => s.id)).toEqual(['cs_other', 'cs_1']);
  });

  it('続けて 2 回呼ぶと、先に開いた Checkout を失効させる', async () => {
    await setBilling({ stripeCustomerId: null });

    const first = await checkout();
    const second = await checkout();

    expect(await first.json()).toEqual({ url: checkoutUrl('cs_1') });
    expect(await second.json()).toEqual({ url: checkoutUrl('cs_2') });
    expect(stripe.customers.create).toHaveBeenCalledTimes(1);
    expect(openCheckouts()).toEqual([
      { id: 'cs_2', customer: await savedCustomerId(), status: 'open' },
    ]);
  });

  it('処理中にもう一度呼ぶと、待たずに 409 を返し、Customer と Checkout を増やさない', async () => {
    await setBilling({ stripeCustomerId: null });
    let respond = () => {};
    const response = new Promise<void>((resolve) => {
      respond = resolve;
    });
    const create = vi
      .mocked(stripe.customers.create)
      .mockImplementationOnce(async () => {
        await response;
        return { id: customerId } as Stripe.Response<Stripe.Customer>;
      });

    const first = checkout();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const second = await checkout();
    respond();

    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: '申し込みを処理中です。少し待ってからやり直してください',
    });
    expect((await first).status).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await savedCustomerId()).toBe(customerId);
    expect(openCheckouts()).toHaveLength(1);
  });

  it('Customer を作った後の処理中も、もう一度呼ぶと 409 を返し、Checkout を増やさない', async () => {
    let respond = () => {};
    const response = new Promise<void>((resolve) => {
      respond = resolve;
    });
    const list = vi
      .mocked(stripe.subscriptions.list)
      .mockImplementationOnce((async () => {
        await response;
        return { data: [] };
      }) as unknown as typeof stripe.subscriptions.list);

    const first = checkout();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const second = await checkout();
    respond();

    expect(second.status).toBe(409);
    expect((await first).status).toBe(200);
    expect(openCheckouts()).toHaveLength(1);
  });

  it('Customer を作った後の Stripe の呼び出しが失敗しても ID を残し、やり直しで増やさない', async () => {
    await setBilling({ stripeCustomerId: null });
    vi.mocked(stripe.subscriptions.list).mockRejectedValueOnce(
      new Error('stripe unavailable'),
    );

    const failed = await checkout();
    const saved = await savedCustomerId();
    const retried = await checkout();

    expect(failed.status).toBe(500);
    expect(saved).not.toBeNull();
    expect(retried.status).toBe(200);
    expect(stripe.customers.create).toHaveBeenCalledTimes(1);
    expect(openCheckouts()).toEqual([
      { id: 'cs_1', customer: saved, status: 'open' },
    ]);
  });

  it('失効の直前に支払いが完了していれば、ポータルの URL を返す', async () => {
    checkouts.push({ id: 'cs_paid', customer: customerId, status: 'open' });
    vi.mocked(stripe.checkout.sessions.expire).mockImplementationOnce(
      async () => {
        subscriptions.push({ customer: customerId, status: 'active' });
        throw new Error('session is complete');
      },
    );

    const res = await checkout();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: PORTAL_URL });
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('失効に失敗して契約も無ければ 500 を返し、新しい Checkout を作らない', async () => {
    checkouts.push({ id: 'cs_open', customer: customerId, status: 'open' });
    vi.mocked(stripe.checkout.sessions.expire).mockRejectedValueOnce(
      new Error('stripe unavailable'),
    );

    const res = await checkout();

    expect(res.status).toBe(500);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('行ロックを保持したまま呼ぶ Stripe の API は、短いタイムアウトで再試行しない', async () => {
    await setBilling({ stripeCustomerId: null });
    await checkout();
    await checkout();

    for (const method of [
      stripe.customers.create,
      stripe.checkout.sessions.list,
      stripe.checkout.sessions.expire,
      stripe.subscriptions.list,
      stripe.checkout.sessions.create,
    ]) {
      const { calls } = vi.mocked(
        method as (...args: unknown[]) => unknown,
      ).mock;
      expect(calls.length).toBeGreaterThan(0);
      for (const args of calls) {
        expect(args.at(-1)).toEqual(LOCKED_REQUEST_OPTIONS);
      }
    }
  });
});
