import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db.js', () => {
  const dbMock = {
    select: vi.fn(),
    execute: vi.fn(),
  };
  return { default: dbMock };
});

import db from '../db.js';
import { checkQuota, getTenantUsage } from './quota.js';

describe('checkQuota with unlimited option', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns allowed without touching the database when unlimited is true', async () => {
    const result = await checkQuota('tenant-id', 'free', 'lineChannels', {
      unlimited: true,
    });
    expect(result).toEqual({ allowed: true, current: 0, limit: -1 });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('still consults the plan limits when unlimited is false', async () => {
    const where = vi
      .fn()
      .mockResolvedValue([{ count: 0 }] as Awaited<ReturnType<typeof where>>);
    const from = vi.fn().mockReturnValue({ where });
    vi.mocked(db.select).mockReturnValue({
      from,
    } as unknown as ReturnType<typeof db.select>);

    const result = await checkQuota('tenant-id', 'free', 'lineChannels', {
      unlimited: false,
    });
    expect(result).toEqual({ allowed: true, current: 0, limit: 1 });
    expect(db.select).toHaveBeenCalled();
  });
});

describe('getTenantUsage with unlimited option', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.execute).mockResolvedValue([
      { channels: '3', forms: '5', subs: '11' },
    ] as never);
  });

  it('reports actual current values but reports limit as -1 (unlimited)', async () => {
    const usage = await getTenantUsage('tenant-id', 'free', {
      unlimited: true,
    });
    expect(usage).toEqual({
      lineChannels: { current: 3, limit: -1 },
      forms: { current: 5, limit: -1 },
      submissionsPerMonth: { current: 11, limit: -1 },
    });
    expect(db.execute).toHaveBeenCalledTimes(1);
  });

  it('reports plan-derived limits when unlimited is false', async () => {
    const usage = await getTenantUsage('tenant-id', 'pro', {
      unlimited: false,
    });
    expect(usage).toEqual({
      lineChannels: { current: 3, limit: 5 },
      forms: { current: 5, limit: -1 },
      submissionsPerMonth: { current: 11, limit: 3000 },
    });
    expect(db.execute).toHaveBeenCalledTimes(1);
  });

  // 管理画面の上限バナーは、利用状況のどれかが上限に達すると出る。
  // メンバーは作成者の 1 人が必ずいるため、利用状況に含めると常に上限に達する。
  it('does not report members, which would always be at the limit', async () => {
    for (const plan of ['free', 'pro']) {
      const usage = await getTenantUsage('tenant-id', plan);
      expect(usage).not.toHaveProperty('members');
    }
  });

  it('passes the start of month as an ISO string, not a Date, to the raw SQL', async () => {
    await getTenantUsage('tenant-id', 'free');
    const query = vi.mocked(db.execute).mock.calls[0]![0] as unknown as {
      queryChunks: unknown[];
    };
    expect(query.queryChunks.some((c) => c instanceof Date)).toBe(false);
    expect(query.queryChunks).toContainEqual(
      expect.stringMatching(/^\d{4}-\d{2}-01T00:00:00\.000Z$/),
    );
  });
});
