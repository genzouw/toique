import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import db from '../db.js';
import { tenants } from '../schema.js';
import usageRoute from './usage.js';

let tenantId: string;

async function getUsage() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('tenant', {
      id: tenantId,
      name: 'usage',
      plan: 'free',
      role: 'admin',
      unlimited: false,
    });
    await next();
  });
  app.route('/api/v1/usage', usageRoute);
  const res = await app.request('/api/v1/usage');
  expect(res.status).toBe(200);
  return (await res.json()) as { plan: string; hasSubscription: boolean };
}

describe('GET /api/v1/usage', () => {
  afterEach(async () => {
    await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it.each([
    { stripeSubscriptionId: `sub_${randomUUID()}`, expected: true },
    { stripeSubscriptionId: null, expected: false },
  ])(
    'free のテナントの契約の有無を hasSubscription で返す (expected: $expected)',
    async ({ stripeSubscriptionId, expected }) => {
      const [t] = await db
        .insert(tenants)
        .values({ name: 'usage', stripeSubscriptionId })
        .returning({ id: tenants.id });
      tenantId = t!.id;

      expect(await getUsage()).toMatchObject({
        plan: 'free',
        hasSubscription: expected,
      });
    },
  );
});
