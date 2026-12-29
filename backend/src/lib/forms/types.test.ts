import { describe, it, expect } from 'vitest';
import {
  FormSchemaInput,
  getStep,
  parseFormSchema,
  type FormSchema,
} from './types.js';

const validSchema: FormSchema = {
  startStep: 'q1',
  steps: {
    q1: {
      type: 'choice',
      prompt: 'Pick one',
      field: 'category',
      choices: [
        { label: 'A', value: 'a', next: 'q2' },
        { label: 'B', value: 'b', next: 'q2' },
      ],
    },
    q2: {
      type: 'text',
      prompt: 'Tell us more',
      field: 'detail',
      next: 'end',
    },
    end: { type: 'end', thanks: 'Thanks!' },
  },
};

describe('getStep', () => {
  it('returns the step when it exists', () => {
    expect(getStep(validSchema, 'q1')?.type).toBe('choice');
    expect(getStep(validSchema, 'end')?.type).toBe('end');
  });

  it('returns null for an unknown step id', () => {
    expect(getStep(validSchema, 'missing')).toBeNull();
  });

  it('returns null for an inherited property name', () => {
    expect(getStep(validSchema, 'constructor')).toBeNull();
  });
});

describe('parseFormSchema', () => {
  it('parses and returns a valid schema', () => {
    const parsed = parseFormSchema(validSchema);
    expect(parsed.startStep).toBe('q1');
    expect(Object.keys(parsed.steps)).toHaveLength(3);
  });

  it('throws when startStep is missing from steps', () => {
    expect(() =>
      parseFormSchema({
        startStep: 'nope',
        steps: { end: { type: 'end', thanks: 'bye' } },
      }),
    ).toThrow(/Invalid form schema/);
  });

  it('throws when a choice has more than 13 choices', () => {
    const tooMany = {
      startStep: 'q1',
      steps: {
        q1: {
          type: 'choice',
          prompt: 'Too many',
          field: 'x',
          choices: Array.from({ length: 14 }, (_, i) => ({
            label: `L${i}`,
            value: `${i}`,
            next: 'end',
          })),
        },
        end: { type: 'end', thanks: 'thanks' },
      },
    };
    expect(() => parseFormSchema(tooMany)).toThrow(/Invalid form schema/);
  });

  it('throws when input is not an object', () => {
    expect(() => parseFormSchema('not-a-form')).toThrow(/Invalid form schema/);
  });
});

describe('FormSchemaInput', () => {
  function withStep(q2: unknown) {
    return { ...validSchema, steps: { ...validSchema.steps, q2 } };
  }

  it('accepts a schema whose every next exists', () => {
    expect(FormSchemaInput.safeParse(validSchema).success).toBe(true);
  });

  it('rejects a text step whose next is missing', () => {
    const result = FormSchemaInput.safeParse(
      withStep({ type: 'text', prompt: 'p', field: 'f', next: 'nope' }),
    );
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual([
      'steps.q2.next',
    ]);
  });

  it('rejects a choice whose next is missing', () => {
    const result = FormSchemaInput.safeParse({
      ...validSchema,
      steps: {
        ...validSchema.steps,
        q1: {
          type: 'choice',
          prompt: 'Pick one',
          field: 'category',
          choices: [
            { label: 'A', value: 'a', next: 'q2' },
            { label: 'B', value: 'b', next: 'nope' },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual([
      'steps.q1.choices.1.next',
    ]);
  });

  it('rejects a next that names an inherited property', () => {
    const result = FormSchemaInput.safeParse(
      withStep({ type: 'text', prompt: 'p', field: 'f', next: 'constructor' }),
    );
    expect(result.success).toBe(false);
  });

  it('rejects a startStep that names an inherited property', () => {
    const result = FormSchemaInput.safeParse({
      startStep: 'constructor',
      steps: { done: { type: 'end', thanks: 't' } },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual([
      'startStep',
    ]);
  });

  it('reports a missing startStep only once', () => {
    const result = FormSchemaInput.safeParse({
      startStep: 'missing',
      steps: { done: { type: 'end', thanks: 't' } },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual([
      'startStep',
    ]);
  });

  it('leaves parseFormSchema lenient so stored forms stay readable', () => {
    // 検証を足す前に保存されたフォームを CSV エクスポートやエンジンが読めるようにする
    const parsed = parseFormSchema(
      withStep({ type: 'text', prompt: 'p', field: 'f', next: 'nope' }),
    );
    expect(parsed.steps.q2).toBeDefined();
  });
});

describe('FormSchemaInput の LINE の上限', () => {
  const build = ({
    stepId = 'q1',
    prompt = '質問',
    thanks = '完了',
    label = 'A',
    value = 'a',
    choiceCount = 1,
  }) => ({
    startStep: stepId,
    steps: {
      [stepId]: {
        type: 'choice',
        prompt,
        field: 'f',
        choices: Array.from({ length: choiceCount }, () => ({
          label,
          value,
          next: 'end',
        })),
      },
      end: { type: 'end', thanks },
    },
  });
  const errorPaths = (input: unknown) =>
    FormSchemaInput.safeParse(input).error?.issues.map((i) =>
      i.path.join('.'),
    ) ?? [];

  it.each([
    // data はちょうど 300 文字
    { stepId: 'あ'.repeat(12), value: 'い'.repeat(20) },
    { prompt: 'a'.repeat(5000), thanks: 'a'.repeat(5000) },
  ])('上限ちょうどは受理する (%#)', (input) => {
    expect(errorPaths(build(input))).toEqual([]);
  });

  it.each([
    // data は 309 文字
    {
      input: { stepId: 'あ'.repeat(13), value: 'い'.repeat(20) },
      path: `steps.${'あ'.repeat(13)}.choices.0.value`,
    },
    { input: { prompt: 'a'.repeat(5001) }, path: 'steps.q1.prompt' },
    { input: { thanks: 'a'.repeat(5001) }, path: 'steps.end.thanks' },
    { input: { prompt: ' \n　' }, path: 'steps.q1.prompt' },
    { input: { thanks: '' }, path: 'steps.end.thanks' },
    { input: { label: ' ' }, path: 'steps.q1.choices.0.label' },
    { input: { choiceCount: 0 }, path: 'steps.q1.choices' },
    { input: { value: '\ud800' }, path: 'steps.q1.choices.0.value' },
    { input: { stepId: 'q\udc00' }, path: 'steps.q\udc00.choices.0.value' },
  ])('$path の違反を拒否する', ({ input, path }) => {
    expect(errorPaths(build(input))).toEqual([path]);
  });

  it('text ステップの空の質問文を拒否する', () => {
    const input = {
      startStep: 'q1',
      steps: {
        q1: { type: 'text', prompt: '', field: 'f', next: 'end' },
        end: { type: 'end', thanks: '完了' },
      },
    };
    expect(errorPaths(input)).toEqual(['steps.q1.prompt']);
  });

  it('保存済みのフォームを読む parseFormSchema は、上限を超えていても読める', () => {
    expect(() =>
      parseFormSchema(build({ prompt: '', choiceCount: 0 })),
    ).not.toThrow();
  });
});
