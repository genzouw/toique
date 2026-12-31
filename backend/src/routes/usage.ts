import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import db from '../db.js';
import { tenants } from '../schema.js';
import { getTenantUsage } from '../lib/quota.js';

// メソッドチェーンで定義する。frontend と共有する型（src/rpc-types.ts）を導くため。
const app = new Hono().get('/', async (c) => {
  const tenant = c.get('tenant');
  const [usage, [t]] = await Promise.all([
    getTenantUsage(tenant.id, tenant.plan, { unlimited: tenant.unlimited }),
    db
      .select({ stripeSubscriptionId: tenants.stripeSubscriptionId })
      .from(tenants)
      .where(eq(tenants.id, tenant.id))
      .limit(1),
  ]);
  // 未払い (unpaid) で free に戻したテナントには契約が残るため、
  // プランとは別に返し、ダッシュボードから契約を管理できるようにする。
  const hasSubscription = Boolean(t?.stripeSubscriptionId);
  return c.json({ plan: tenant.plan, hasSubscription, usage });
});

export default app;
export type UsageRoute = typeof app;
