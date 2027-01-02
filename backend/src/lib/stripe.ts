import Stripe from 'stripe';

if (!process.env.STRIPE_SECRET_KEY) {
  console.warn('STRIPE_SECRET_KEY is not set');
}

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? '', {
  apiVersion: '2026-11-18.endive',
});

if (!process.env.STRIPE_PRO_PRICE_ID) {
  console.warn('STRIPE_PRO_PRICE_ID is not set');
}

export const STRIPE_PRO_PRICE_ID = process.env.STRIPE_PRO_PRICE_ID ?? '';

/** DB の行ロックと接続を保持したまま呼ぶときの設定。応答を長く待たず、クライアント内でも再試行しない */
export const LOCKED_REQUEST_OPTIONS = { timeout: 5000, maxNetworkRetries: 0 };

/**
 * 契約が終了し、以後の請求が無いか。
 * 未払い (unpaid) や初回の支払い待ち (incomplete) は、支払えば再開するため終了とみなさない
 */
export function isTerminated(status: Stripe.Subscription.Status): boolean {
  return status === 'canceled' || status === 'incomplete_expired';
}
