export type PlanId = 'free' | 'pro';

// メンバー数は上限に含めない。メンバーを招待する経路が無く、どのプランも
// 1 組織 1 ユーザーで、上限として判定する箇所も無いため。
export type PlanLimits = {
  lineChannels: number; // -1 = unlimited
  forms: number;
  submissionsPerMonth: number;
};

export const PLAN_LIMITS: Record<PlanId, PlanLimits> = {
  free: { lineChannels: 1, forms: 3, submissionsPerMonth: 100 },
  pro: { lineChannels: 5, forms: -1, submissionsPerMonth: 3000 },
};

export const PLAN_LABELS: Record<PlanId, string> = {
  free: 'Free',
  pro: 'Pro',
};

export const PLAN_PRICES: Record<PlanId, number> = {
  free: 0,
  pro: 2980,
};

export function getPlanLimits(plan: string): PlanLimits {
  return PLAN_LIMITS[plan as PlanId] ?? PLAN_LIMITS.free;
}
