import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { buildStepMessages } from './messages.js';
import { FormSchemaInput } from './types.js';

const text = (maxLength: number) =>
  fc.string({ unit: fc.constantFrom('a', 'あ', '😀', '&', ' '), maxLength });

// 上限の前後を通るよう、短い文字列と上限付近の長さを混ぜる
const message = fc.oneof(
  text(20),
  fc.integer({ min: 4998, max: 5002 }).map((n) => 'あ'.repeat(n)),
);

const choices = fc.oneof(
  fc.array(fc.record({ label: text(22), value: text(35) }), { maxLength: 3 }),
  // 件数の上限 (13 件) の前後
  fc
    .integer({ min: 12, max: 14 })
    .map((n) =>
      Array.from({ length: n }, (_, i) => ({ label: `L${i}`, value: `${i}` })),
    ),
);

const form = fc
  .record({
    id: text(20),
    prompt: message,
    thanks: message,
    textPrompt: message,
    choices,
  })
  .map(({ id, prompt, textPrompt, thanks, choices }) => ({
    startStep: `q${id}`,
    steps: {
      [`q${id}`]: {
        type: 'choice',
        prompt,
        field: 'f',
        choices: choices.map((c) => ({ ...c, next: 'text' })),
      },
      text: { type: 'text', prompt: textPrompt, field: 't', next: 'end' },
      end: { type: 'end', thanks },
    },
  }));

it('保存できるフォームから組み立てたメッセージは、LINE の上限に収まる', async () => {
  let accepted = 0;
  await fc.assert(
    fc.property(form, (input) => {
      const result = FormSchemaInput.safeParse(input);
      if (!result.success) return;
      accepted++;
      for (const [id, step] of Object.entries(result.data.steps)) {
        for (const m of buildStepMessages(id, step)) {
          expect(m.text.trim()).not.toBe('');
          expect(m.text.length).toBeLessThanOrEqual(5000);
          if (step.type !== 'choice') continue;
          const items = m.quickReply?.items ?? [];
          // buildStepMessages は超過分を切り捨てるため、入力と一致することを見て検証の漏れを隠させない
          expect(items.map(({ action }) => action.label)).toEqual(
            step.choices.map((c) => c.label),
          );
          expect(items.length).toBeGreaterThanOrEqual(1);
          expect(items.length).toBeLessThanOrEqual(13);
          for (const { action } of items) {
            expect(action.label.trim()).not.toBe('');
            expect(action.label.length).toBeLessThanOrEqual(20);
            expect(action.data?.length).toBeLessThanOrEqual(300);
          }
        }
      }
    }),
    // 変更と無関係な PR が乱数の違いで落ちないよう固定する
    { numRuns: 1000, seed: 1 },
  );
  // 入力がすべて拒否されると上の検査は何も確かめないため、受理した件数も見る
  expect(accepted).toBeGreaterThan(50);
});
