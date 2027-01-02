import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import Stripe from 'stripe';
import { tenants } from '../../schema.js';

// 署名付きの模擬イベントをアプリ全体へ送り、tenants の課金状態の変化を固定する。
// index.ts のミドルウェアが正規のイベントを拒否する退行も検出するため、
// このルート単体ではなく index.ts を読み込む。
const WEBHOOK_SECRET = 'whsec_test_dummy'; // pragma: allowlist secret

// lib/stripe.ts は読み込み時に STRIPE_SECRET_KEY を参照するため、import より前に設定する。
vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy'; // pragma: allowlist secret
});
// 本番の Bun は stripe の exports の bun 条件で worker 向けビルドを読み込み、そこでは同期版の
// 署名検証が使えない。Vitest は Node 向けビルドを選ぶため、本番と同じビルドへ差し替える。
// 相対パスのままだと Bun で実行した Vitest が解決できないので、このファイル基準の URL にする。
vi.mock('stripe', () =>
  vi.importActual(
    // fallow-ignore-next-line unresolved-import -- backend の依存を入れない環境では解決できない
    new URL(
      '../../../node_modules/stripe/esm/stripe.esm.worker.js',
      import.meta.url,
    ).pathname,
  ),
);
vi.mock('@hono/node-server', () => ({ serve: vi.fn() }));
vi.mock('../../auth/better-auth.js', () => ({
  auth: {
    api: { getSession: async () => null },
    handler: async () => new Response(null, { status: 404 }),
  },
}));

const { default: app } = await import('../../index.js');
const { default: db } = await import('../../db.js');
const { stripe } = await import('../../lib/stripe.js');
const { logger } = await import('../../lib/logger.js');

const signer = new Stripe('sk_test_dummy');

function sign(payload: string, secret = WEBHOOK_SECRET, timestamp?: number) {
  return signer.webhooks.generateTestHeaderStringAsync({
    payload,
    secret,
    ...(timestamp === undefined ? {} : { timestamp }),
  });
}

function post(payload: string, signature?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (signature !== undefined) headers['stripe-signature'] = signature;
  return app.request('/webhooks/stripe', {
    method: 'POST',
    headers,
    body: payload,
  });
}

function eventPayload(type: string, object: Record<string, unknown>) {
  return JSON.stringify({
    id: `evt_${randomUUID()}`,
    object: 'event',
    type,
    data: { object },
  });
}

async function deliver(type: string, object: Record<string, unknown>) {
  const payload = eventPayload(type, object);
  const res = await post(payload, await sign(payload));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ received: true });
}

const createdIds: string[] = [];

async function createTenant(plan: 'free' | 'pro') {
  const subscriptionId = plan === 'pro' ? `sub_${randomUUID()}` : null;
  const [row] = await db
    .insert(tenants)
    .values({
      name: 'stripe-webhook',
      plan,
      stripeSubscriptionId: subscriptionId,
    })
    .returning({ id: tenants.id });
  createdIds.push(row!.id);
  return { id: row!.id, subscriptionId };
}

async function billingState(id: string) {
  const [row] = await db
    .select({
      plan: tenants.plan,
      stripeSubscriptionId: tenants.stripeSubscriptionId,
    })
    .from(tenants)
    .where(eq(tenants.id, id));
  return row;
}

// updated の処理が取り直す現在の status を差し替える（Stripe の API は呼ばない）
function currentStatus(status: Stripe.Subscription.Status) {
  return vi
    .spyOn(stripe.subscriptions, 'retrieve')
    .mockResolvedValue({ status } as Stripe.Response<Stripe.Subscription>);
}

const FREE = { plan: 'free', stripeSubscriptionId: null };
const free = (subscriptionId: string | null) => ({
  plan: 'free',
  stripeSubscriptionId: subscriptionId,
});
const pro = (subscriptionId: string | null) => ({
  plan: 'pro',
  stripeSubscriptionId: subscriptionId,
});

describe('POST /webhooks/stripe', () => {
  beforeEach(() => {
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (createdIds.length > 0) {
      await db.delete(tenants).where(inArray(tenants.id, createdIds));
      createdIds.length = 0;
    }
  });

  describe('checkout.session.completed', () => {
    it('metadata.tenantId のテナントだけを pro にしてサブスクリプション ID を保存する', async () => {
      const target = await createTenant('free');
      const other = await createTenant('free');
      const subscriptionId = `sub_${randomUUID()}`;
      const retrieve = currentStatus('active');

      await deliver('checkout.session.completed', {
        metadata: { tenantId: target.id },
        subscription: subscriptionId,
      });

      expect(retrieve).toHaveBeenCalledWith(subscriptionId, undefined, {
        timeout: 5000,
        maxNetworkRetries: 0,
      });
      expect(await billingState(target.id)).toEqual(pro(subscriptionId));
      expect(await billingState(other.id)).toEqual(FREE);
    });

    it.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
      '現在の status が %s の契約の再送では、テナントを free のまま変えない',
      async (status) => {
        const target = await createTenant('free');
        currentStatus(status);

        await deliver('checkout.session.completed', {
          metadata: { tenantId: target.id },
          subscription: `sub_${randomUUID()}`,
        });

        expect(await billingState(target.id)).toEqual(FREE);
      },
    );

    describe('別の契約の ID が保存されているとき', () => {
      // 新しい契約は active とし、前の契約の照会だけを差し替える
      async function completeSecondCheckout(
        previous: () => Promise<{ status: Stripe.Subscription.Status }>,
      ) {
        const target = await createTenant('pro');
        const subscriptionId = `sub_${randomUUID()}`;
        vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementation(
          async (id) =>
            (id === target.subscriptionId
              ? await previous()
              : { status: 'active' }) as Stripe.Response<Stripe.Subscription>,
        );
        const error = vi.spyOn(logger, 'error').mockImplementation(() => {});

        await deliver('checkout.session.completed', {
          metadata: { tenantId: target.id },
          subscription: subscriptionId,
        });

        expect(await billingState(target.id)).toEqual(pro(subscriptionId));
        return {
          error,
          ids: {
            tenantId: target.id,
            previousSubscriptionId: target.subscriptionId,
            subscriptionId,
          },
        };
      }

      it.each([
        'active',
        'trialing',
        'past_due',
        'unpaid',
        'paused',
        'incomplete',
      ] as const)(
        '前の契約の status が %s なら、二重契約をエラーログに残す',
        async (status) => {
          const { error, ids } = await completeSecondCheckout(async () => ({
            status,
          }));

          expect(error.mock.calls).toEqual([
            [
              '[stripe-webhook] duplicate subscription',
              {
                operation: 'stripe-webhook/duplicate-subscription',
                previousStatus: status,
                ...ids,
              },
            ],
          ]);
        },
      );

      it.each(['canceled', 'incomplete_expired'] as const)(
        '前の契約の status が %s なら、再契約としてエラーログを残さない',
        async (status) => {
          const { error } = await completeSecondCheckout(async () => ({
            status,
          }));

          expect(error).not.toHaveBeenCalled();
        },
      );

      it('前の契約を確認できなくても契約は反映し、確認できなかったことをエラーログに残す', async () => {
        const err = new Error('stripe unavailable');
        const { error, ids } = await completeSecondCheckout(async () => {
          throw err;
        });

        expect(error.mock.calls).toEqual([
          [
            '[stripe-webhook] duplicate subscription check failed',
            {
              operation: 'stripe-webhook/duplicate-subscription-check',
              err,
              ...ids,
            },
          ],
        ]);
      });
    });

    it('同じ契約のイベントが再送されても、二重契約として扱わない', async () => {
      const target = await createTenant('pro');
      currentStatus('active');
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});

      await deliver('checkout.session.completed', {
        metadata: { tenantId: target.id },
        subscription: target.subscriptionId,
      });

      expect(error).not.toHaveBeenCalled();
      expect(await billingState(target.id)).toEqual(pro(target.subscriptionId));
    });

    it('現在の status を取得できなければ 500 を返し、テナントを変えない', async () => {
      const target = await createTenant('free');
      vi.spyOn(stripe.subscriptions, 'retrieve').mockRejectedValue(
        new Error('stripe unavailable'),
      );
      const payload = eventPayload('checkout.session.completed', {
        metadata: { tenantId: target.id },
        subscription: `sub_${randomUUID()}`,
      });

      const res = await post(payload, await sign(payload));

      expect(res.status).toBe(500);
      expect(await billingState(target.id)).toEqual(FREE);
    });

    it('テナントが存在しなければ、Stripe に照会せず 200 を返す', async () => {
      const retrieve = currentStatus('active');

      await deliver('checkout.session.completed', {
        metadata: { tenantId: randomUUID() },
        subscription: `sub_${randomUUID()}`,
      });

      expect(retrieve).not.toHaveBeenCalled();
    });

    it.each([
      ['metadata.tenantId が無い', false, true],
      ['subscription が無い', true, false],
    ])('%s ときはテナントを変えない', async (_, withTenant, withSub) => {
      const target = await createTenant('free');

      await deliver('checkout.session.completed', {
        metadata: withTenant ? { tenantId: target.id } : {},
        subscription: withSub ? `sub_${randomUUID()}` : null,
      });

      expect(await billingState(target.id)).toEqual(FREE);
    });
  });

  describe('customer.subscription.deleted', () => {
    it('サブスクリプション ID が一致するテナントだけを free に戻す', async () => {
      // 検索条件が抜けると先に作った行が選ばれやすいので、other を先に作る
      const other = await createTenant('pro');
      const target = await createTenant('pro');

      await deliver('customer.subscription.deleted', {
        id: target.subscriptionId,
        status: 'canceled',
      });

      expect(await billingState(target.id)).toEqual(FREE);
      expect(await billingState(other.id)).toEqual(pro(other.subscriptionId));
    });

    it('一致するテナントが無くても 200 を返し、他のテナントを変えない', async () => {
      const other = await createTenant('pro');

      await deliver('customer.subscription.deleted', {
        id: `sub_${randomUUID()}`,
        status: 'canceled',
      });

      expect(await billingState(other.id)).toEqual(pro(other.subscriptionId));
    });
  });

  describe('customer.subscription.updated', () => {
    it('status が canceled なら一致するテナントだけを free に戻す', async () => {
      // 検索条件が抜けると先に作った行が選ばれやすいので、other を先に作る
      const other = await createTenant('pro');
      const target = await createTenant('pro');

      await deliver('customer.subscription.updated', {
        id: target.subscriptionId,
        status: 'canceled',
      });

      expect(await billingState(target.id)).toEqual(FREE);
      expect(await billingState(other.id)).toEqual(pro(other.subscriptionId));
    });

    it('status が unpaid なら ID を残して一致するテナントだけを free に戻し、active に回復したら pro に戻す', async () => {
      // 検索条件が抜けると先に作った行が選ばれやすいので、other を先に作る
      const other = await createTenant('pro');
      const target = await createTenant('pro');
      const event = (status: string) =>
        deliver('customer.subscription.updated', {
          id: target.subscriptionId,
          status,
        });

      const retrieve = currentStatus('unpaid');
      await event('unpaid');

      expect(retrieve).toHaveBeenCalledWith(target.subscriptionId, undefined, {
        timeout: 5000,
        maxNetworkRetries: 0,
      });
      expect(await billingState(target.id)).toEqual(
        free(target.subscriptionId),
      );
      expect(await billingState(other.id)).toEqual(pro(other.subscriptionId));

      currentStatus('active');
      await event('active');

      expect(await billingState(target.id)).toEqual(pro(target.subscriptionId));
      expect(await billingState(other.id)).toEqual(pro(other.subscriptionId));
    });

    it.each([
      ['active', 'unpaid', 'free'],
      ['unpaid', 'active', 'pro'],
    ] as const)(
      '古い %s のイベントが届いても、現在の status が %s なら %s にする',
      async (eventStatus, status, plan) => {
        const target = await createTenant('pro');
        currentStatus(status);

        await deliver('customer.subscription.updated', {
          id: target.subscriptionId,
          status: eventStatus,
        });

        expect(await billingState(target.id)).toEqual({
          plan,
          stripeSubscriptionId: target.subscriptionId,
        });
      },
    );

    it('同じ契約のイベントが重なっても、先に取得した古い status で上書きしない', async () => {
      const target = await createTenant('pro');
      let respondToFirst = () => {};
      const firstResponse = new Promise<void>((resolve) => {
        respondToFirst = resolve;
      });
      const response = (status: Stripe.Subscription.Status) =>
        ({ status }) as Stripe.Response<Stripe.Subscription>;
      const retrieve = vi
        .spyOn(stripe.subscriptions, 'retrieve')
        .mockImplementationOnce(async () => {
          await firstResponse;
          return response('unpaid');
        })
        .mockResolvedValue(response('active'));
      const event = (status: string) =>
        deliver('customer.subscription.updated', {
          id: target.subscriptionId,
          status,
        });

      const first = event('unpaid');
      await vi.waitFor(() => expect(retrieve).toHaveBeenCalledTimes(1));
      const second = event('active');
      // 直列化されていなければ、この待ち時間のうちに後の処理が status を取得して書き込む
      await new Promise((resolve) => setTimeout(resolve, 500));
      const callsWhileFirstPending = retrieve.mock.calls.length;
      respondToFirst();
      await Promise.all([first, second]);

      expect(callsWhileFirstPending).toBe(1);
      expect(await billingState(target.id)).toEqual(pro(target.subscriptionId));
    });

    it('現在の status が canceled なら、古い active のイベントでも free に戻して ID を消す', async () => {
      const target = await createTenant('pro');
      currentStatus('canceled');

      await deliver('customer.subscription.updated', {
        id: target.subscriptionId,
        status: 'active',
      });

      expect(await billingState(target.id)).toEqual(FREE);
    });

    it('status が past_due ならプランを変えない', async () => {
      const target = await createTenant('pro');

      await deliver('customer.subscription.updated', {
        id: target.subscriptionId,
        status: 'past_due',
      });

      expect(await billingState(target.id)).toEqual(pro(target.subscriptionId));
    });

    it('一致するテナントが無ければ、Stripe に照会せず 200 を返す', async () => {
      const retrieve = currentStatus('active');

      await deliver('customer.subscription.updated', {
        id: `sub_${randomUUID()}`,
        status: 'active',
      });

      expect(retrieve).not.toHaveBeenCalled();
    });

    it('現在の status を取得できなければ 500 を返し、テナントを変えない', async () => {
      const target = await createTenant('pro');
      vi.spyOn(stripe.subscriptions, 'retrieve').mockRejectedValue(
        new Error('stripe unavailable'),
      );
      const payload = eventPayload('customer.subscription.updated', {
        id: target.subscriptionId,
        status: 'unpaid',
      });

      const res = await post(payload, await sign(payload));

      expect(res.status).toBe(500);
      expect(await billingState(target.id)).toEqual(pro(target.subscriptionId));
    });
  });

  it('扱わないイベントは 200 を返してテナントを変えない', async () => {
    const target = await createTenant('pro');

    await deliver('invoice.payment_failed', {
      subscription: target.subscriptionId,
      metadata: { tenantId: target.id },
    });

    expect(await billingState(target.id)).toEqual(pro(target.subscriptionId));
  });

  describe('署名検証', () => {
    // どのケースも、受け付けてしまえば free に戻るイベントを送る
    const cases: [string, (payload: string) => Promise<Response>, string][] = [
      [
        '署名ヘッダーが無い',
        async (p) => post(p),
        'Missing signature or webhook secret',
      ],
      [
        'STRIPE_WEBHOOK_SECRET が未設定',
        async (p) => {
          const signature = await sign(p);
          vi.stubEnv('STRIPE_WEBHOOK_SECRET', '');
          return post(p, signature);
        },
        'Missing signature or webhook secret',
      ],
      [
        '別のシークレットで署名した',
        async (p) => post(p, await sign(p, 'whsec_other')),
        'Invalid signature',
      ],
      [
        '署名後に本文を書き換えた',
        async (p) => post(`${p} `, await sign(p)),
        'Invalid signature',
      ],
      [
        '署名の時刻が許容範囲より古い',
        async (p) =>
          post(
            p,
            await sign(p, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600),
          ),
        'Invalid signature',
      ],
    ];

    it.each(cases)(
      '%s リクエストは 400 で拒否し、テナントを変えない',
      async (_, send, message) => {
        const target = await createTenant('pro');
        const payload = eventPayload('customer.subscription.deleted', {
          id: target.subscriptionId,
        });

        const res = await send(payload);

        expect(res.status).toBe(400);
        expect(await res.text()).toBe(message);
        expect(await billingState(target.id)).toEqual(
          pro(target.subscriptionId),
        );
      },
    );
  });
});
