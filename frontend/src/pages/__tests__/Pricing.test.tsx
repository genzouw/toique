import { render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import {
  PLAN_LABELS,
  PLAN_LIMITS,
  PLAN_PRICES as BACKEND_PLAN_PRICES,
  type PlanId,
} from '../../../../backend/src/lib/plan-config';
import { getFaq } from '../../lib/faqs';
import { PLAN_PRICES, formatPriceWithSymbol } from '../../lib/pricing';
import Landing from '../Landing';
import Pricing from '../Pricing';

// 料金ページ・FAQ・LP の上限と料金は frontend に手書きしているため、backend の値と一致することを検査する。
// 上限は backend の判定に使う値、料金は backend の定義値と比べる。
// 請求額を決める Stripe の価格 (STRIPE_PRO_PRICE_ID) との一致は検査しない。

vi.mock('../../lib/auth-client', () => ({
  useSession: () => ({ data: null }),
}));

// backend の上限のキーと、料金ページの項目の対応。
const LIMIT_ROWS: Record<string, { label: string; unit: string }> = {
  lineChannels: { label: 'LINEチャネル', unit: '' },
  forms: { label: 'フォーム数', unit: '' },
  submissionsPerMonth: { label: '回答受信数 / 月', unit: '件' },
  members: { label: 'メンバー数', unit: '' },
};

const formatNumber = (n: number) => n.toLocaleString('ja-JP');

const answerOf = (slug: string) => getFaq(slug)?.answerParagraphs.join('');

const { free, pro } = PLAN_LIMITS;

// 文に数値を書かない形も認め、書く場合は backend の値に限る。
// Pro の値だけか、Pro と Free の値をこの順に並べた形を通し、外れた項目を返す。
function findLimitMismatches(text: string) {
  return (
    [
      ['submissionsPerMonth', /月(?:あたり|間)?\s*([\d,]+)\s*件/g],
      ['lineChannels', /(\d+)\s*(?:つの\s*)?(?:LINE\s*)?チャネル/g],
    ] as const
  ).flatMap(([key, pattern]) => {
    const counts = [...text.matchAll(pattern)].map((m) => m[1]).join(' / ');
    const proValue = formatNumber(pro[key]);
    const allowed = ['', proValue, `${proValue} / ${formatNumber(free[key])}`];
    return allowed.includes(counts) ? [] : [`${key}: ${counts}`];
  });
}

describe('料金とプラン上限の表示', () => {
  it('PLAN_PRICES が backend と一致する', () => {
    expect(PLAN_PRICES).toEqual(BACKEND_PLAN_PRICES);
  });

  it.each(Object.keys(PLAN_LIMITS) as PlanId[])(
    '料金ページの %s プランが backend の料金と上限を表示する',
    (planId) => {
      render(
        <MemoryRouter>
          <Pricing />
        </MemoryRouter>,
      );

      const card = screen.getByText(PLAN_LABELS[planId], {
        selector: 'div',
      }).parentElement!;
      expect(
        within(card).getByText(
          formatPriceWithSymbol(BACKEND_PLAN_PRICES[planId]),
        ),
      ).toBeInTheDocument();

      const rows = within(card)
        .getAllByRole('listitem')
        .map((item) => item.textContent);
      for (const [key, limit] of Object.entries(PLAN_LIMITS[planId])) {
        const row = LIMIT_ROWS[key];
        expect(row, `LIMIT_ROWS に ${key} が無い`).toBeDefined();
        const value =
          limit === -1 ? '無制限' : `${formatNumber(limit)}${row!.unit}`;
        expect(rows).toContain(`${row!.label}: ${value}`);
      }
    },
  );

  it('FAQ の本文の上限が backend と一致する', () => {
    expect(answerOf('pricing-free-limits')).toContain(
      `LINE チャネル ${free.lineChannels} 件、フォーム ${free.forms} 件まで作成でき、月あたり ${formatNumber(free.submissionsPerMonth)} 件の回答受信まで`,
    );
    expect(answerOf('line-multi-channel')).toContain(
      `Free プランでは ${free.lineChannels} チャネル、Pro プランでは ${pro.lineChannels} チャネルまで`,
    );
  });

  it('料金ページの meta description の上限が backend と一致する', () => {
    render(
      <MemoryRouter>
        <Pricing />
      </MemoryRouter>,
    );

    const description = document
      .querySelector('meta[name="description"]')!
      .getAttribute('content')!;
    expect(findLimitMismatches(description)).toEqual([]);
  });

  it('LP の本文の上限が backend と一致する', () => {
    const { container } = render(
      <MemoryRouter>
        <Landing />
      </MemoryRouter>,
    );

    // JSON-LD にも同じ回答が入るため、画面の本文だけを読む。
    container.querySelectorAll('script').forEach((script) => script.remove());

    expect(findLimitMismatches(container.textContent!)).toEqual([]);
  });
});
