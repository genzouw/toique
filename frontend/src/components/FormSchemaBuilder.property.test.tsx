import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import FormSchemaBuilder from './FormSchemaBuilder';

const schema = {
  startStep: 'a',
  steps: {
    a: { type: 'text', prompt: 'Q1', field: 'a', next: 'b' },
    b: { type: 'text', prompt: 'Q2', field: 'b', next: 'done' },
    done: { type: 'end', thanks: 'ありがとう' },
  },
};

const BUTTONS = {
  add: '新しいステップを追加',
  remove: 'ステップを削除',
  up: 'ステップを上へ移動',
  down: 'ステップを下へ移動',
} as const;

const operation = fc.record({
  kind: fc.constantFrom('add', 'remove', 'up', 'down'),
  position: fc.nat({ max: 5 }),
});

type BuiltSchema = { steps: Record<string, unknown> };

it('追加・削除・移動をどの順に行っても、画面の全ステップが保存用のスキーマに残る', async () => {
  await fc.assert(
    fc.property(fc.array(operation, { maxLength: 8 }), (operations) => {
      const onChange = vi.fn<(s: BuiltSchema | null) => void>();
      render(<FormSchemaBuilder schema={schema} onChange={onChange} />);
      try {
        for (const { kind, position } of operations) {
          const buttons = screen.queryAllByLabelText(BUTTONS[kind]);
          const button = buttons[position % Math.max(buttons.length, 1)];
          if (button) fireEvent.click(button);
        }
        const { lastCall } = onChange.mock;
        const built = lastCall ? lastCall[0] : schema;
        // null は名前か field が重複していることを表す
        if (!built) throw new Error('ステップが重複している');
        // 名前の入力欄は完了ステップには無いため、キー数は入力欄の数より 1 多い
        const shown = screen.queryAllByLabelText(/^ステップ \d+ の名前$/);
        expect(Object.keys(built.steps)).toHaveLength(shown.length + 1);
      } finally {
        cleanup();
      }
    }),
    {
      // jsdom で毎回描画し直すため、既定の 100 回より減らしている
      numRuns: 50,
      // 変更と無関係な PR が乱数の違いで落ちないよう固定する
      seed: 1,
      // 追加した名前が既存のステップ名と重複していた操作列
      examples: [
        [
          [
            { kind: 'add', position: 0 },
            { kind: 'remove', position: 0 },
            { kind: 'add', position: 0 },
          ],
        ],
      ],
    },
  );
}, 30_000);

// 分岐・合流・循環・たどれないステップを含む、行き先が全て実在するスキーマ
const anySchema = fc.integer({ min: 1, max: 4 }).chain((count) => {
  const ids = Array.from({ length: count }, (_, i) => `s${i}`);
  const next = fc.constantFrom(...ids);
  const step = (id: string) =>
    fc.oneof(
      next.map((to) => ({ type: 'text', prompt: 'Q', field: id, next: to })),
      fc.array(next, { minLength: 1, maxLength: 3 }).map((targets) => ({
        type: 'choice',
        prompt: 'Q',
        field: id,
        choices: targets.map((to) => ({ label: 'x', value: 'x', next: to })),
      })),
      fc.constant({ type: 'end', thanks: 'ありがとう' }),
    );
  return fc.tuple(...ids.map(step)).map((steps) => ({
    startStep: 's0',
    steps: Object.fromEntries(ids.map((id, i) => [id, steps[i]])),
  }));
});

const withoutThanks = (steps: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(steps).map(([id, step]) => [
      id,
      { ...(step as object), thanks: undefined },
    ]),
  );

it('どんな行き先のフォームでも、文言の編集でステップと行き先が変わらない', async () => {
  let edited = 0;
  await fc.assert(
    fc.property(anySchema, (initial) => {
      const onChange = vi.fn<(s: BuiltSchema | null) => void>();
      render(<FormSchemaBuilder schema={initial} onChange={onChange} />);
      try {
        // 編集できるフォームには、完了メッセージの欄が必ず 1 つある
        const thanks = screen.queryByLabelText('完了メッセージ');
        if (thanks) {
          edited++;
          fireEvent.change(thanks, { target: { value: '変えた文言' } });
        }
        // onChange が呼ばれなければ、読み込んだスキーマがそのまま保存される
        const { lastCall } = onChange.mock;
        const saved = lastCall ? lastCall[0] : initial;
        if (!saved) throw new Error('ステップが重複している');
        expect(withoutThanks(saved.steps)).toEqual(
          withoutThanks(initial.steps),
        );
      } finally {
        cleanup();
      }
    }),
    { numRuns: 300, seed: 1 },
  );
  // 編集できるフォームが 1 件も生成されなければ、編集後のスキーマを確かめていない
  expect(edited).toBeGreaterThan(0);
}, 30_000);
