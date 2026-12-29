import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import FormSchemaBuilder from './FormSchemaBuilder';

// テキスト → 選択肢 → 完了 の 3 ステップ
const schema = {
  startStep: 'a',
  steps: {
    a: { type: 'text', prompt: 'Q1', field: 'a', next: 'b' },
    b: {
      type: 'choice',
      prompt: 'Q2',
      field: 'b',
      choices: [{ label: 'x', value: 'x', next: 'done' }],
    },
    done: { type: 'end', thanks: 'ありがとう' },
  },
};

type BuiltSchema = {
  startStep: string;
  steps: Record<string, Record<string, unknown>>;
};

function setup(initial: BuiltSchema = schema) {
  const onChange =
    vi.fn<
      (s: { startStep: string; steps: Record<string, unknown> } | null) => void
    >();
  render(<FormSchemaBuilder schema={initial} onChange={onChange} />);
  // buildSchema は各ステップをオブジェクトで組み立てるため、検証用に型を絞る
  const lastSchema = (): BuiltSchema => {
    const call = onChange.mock.calls.at(-1);
    if (!call) throw new Error('onChange が呼ばれていない');
    return call[0] as BuiltSchema;
  };
  return { lastSchema, onChange };
}

describe('FormSchemaBuilder', () => {
  it('ステップを下へ移動すると順序が入れ替わる', () => {
    const { lastSchema } = setup();

    fireEvent.click(
      screen.getAllByRole('button', { name: 'ステップを下へ移動' })[0]!,
    );

    const built = lastSchema();
    expect(built.startStep).toBe('b');
    expect(built.steps.b?.choices).toEqual([
      { label: 'x', value: 'x', next: 'a' },
    ]);
    expect(built.steps.a?.next).toBe('done');
  });

  it('ステップを削除すると次のステップが先頭になる', () => {
    const { lastSchema } = setup();

    fireEvent.click(
      screen.getAllByRole('button', { name: 'ステップを削除' })[0]!,
    );

    const built = lastSchema();
    expect(built.startStep).toBe('b');
    expect(Object.keys(built.steps)).toEqual(['b', 'done']);
  });

  it('ステップ名を変えると field も同じ値になる', () => {
    const { lastSchema } = setup();

    fireEvent.change(screen.getByLabelText('ステップ 1 の名前'), {
      target: { value: 'z' },
    });

    expect(lastSchema().steps.z).toMatchObject({ type: 'text', field: 'z' });
  });

  it('種類を選択肢に変えると空の選択肢が 1 つ入る', () => {
    const { lastSchema } = setup();

    fireEvent.change(screen.getByLabelText('ステップ 1 の種類'), {
      target: { value: 'choice' },
    });

    expect(lastSchema().steps.a).toMatchObject({
      type: 'choice',
      choices: [{ label: '', value: '', next: 'b' }],
    });
  });

  it('選択肢の文言を変えると value も同じ値になる', () => {
    const { lastSchema } = setup();

    fireEvent.change(screen.getByLabelText('ステップ 2 の選択肢 1'), {
      target: { value: 'y' },
    });

    expect(lastSchema().steps.b?.choices).toEqual([
      { label: 'y', value: 'y', next: 'done' },
    ]);
  });

  it('選択肢を追加・削除できる', () => {
    const { lastSchema } = setup();

    fireEvent.click(
      screen.getByRole('button', { name: 'ステップ 2 に選択肢を追加' }),
    );
    expect(lastSchema().steps.b?.choices).toHaveLength(2);

    fireEvent.click(
      screen.getAllByRole('button', { name: '選択肢を削除' })[0]!,
    );
    expect(lastSchema().steps.b?.choices).toEqual([
      { label: '', value: '', next: 'done' },
    ]);
  });

  describe('一列に並べられないフォーム', () => {
    const text = (next: string) => ({
      type: 'text',
      prompt: 'Q',
      field: next,
      next,
    });
    const done = { type: 'end', thanks: 'ありがとう' };

    it.each<{ name: string; steps: BuiltSchema['steps'] }>([
      {
        name: '選択肢ごとに行き先が違う',
        steps: {
          a: {
            type: 'choice',
            prompt: 'Q1',
            field: 'a',
            choices: [
              { label: 'x', value: 'x', next: 'b' },
              { label: 'y', value: 'y', next: 'c' },
            ],
          },
          b: text('done'),
          c: text('done'),
          done,
        },
      },
      {
        name: '途中の質問を飛ばす選択肢がある',
        steps: {
          a: {
            type: 'choice',
            prompt: 'Q1',
            field: 'a',
            choices: [
              { label: 'x', value: 'x', next: 'b' },
              { label: 'y', value: 'y', next: 'done' },
            ],
          },
          b: text('done'),
          done,
        },
      },
      {
        name: '前の質問へ戻る',
        steps: { a: text('b'), b: text('a'), done },
      },
      {
        name: 'どこからもたどれないステップがある',
        steps: { a: text('done'), b: text('done'), done },
      },
      {
        name: '選択肢が空の質問で終わり、完了ステップが無い',
        steps: {
          a: { type: 'choice', prompt: 'Q1', field: 'a', choices: [] },
        },
      },
      {
        name: '選択肢が空の質問の先に、たどれない「完了」がある',
        steps: {
          a: { type: 'choice', prompt: 'Q1', field: 'a', choices: [] },
          完了: done,
        },
      },
    ])('$name: 編集欄の代わりに案内を出す', ({ steps }) => {
      const { onChange } = setup({ startStep: 'a', steps });

      expect(
        screen.getByText(/JSON タブで編集してください/),
      ).toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    });

    it('全ての選択肢の行き先が同じなら、これまでどおり編集できる', () => {
      const choices = [
        { label: 'x', value: 'x', next: 'done' },
        { label: 'y', value: 'y', next: 'done' },
      ];
      const { lastSchema } = setup({
        startStep: 'a',
        steps: {
          a: { type: 'choice', prompt: 'Q1', field: 'a', choices },
          done,
        },
      });

      fireEvent.change(screen.getByLabelText('ステップ 1 の質問文'), {
        target: { value: 'Q1 改' },
      });

      expect(lastSchema().steps.a).toEqual({
        type: 'choice',
        prompt: 'Q1 改',
        field: 'a',
        choices,
      });
    });
  });

  describe('ステップ名と field の重複', () => {
    const rename = (n: number, value: string) =>
      fireEvent.change(screen.getByLabelText(`ステップ ${n} の名前`), {
        target: { value },
      });
    // b の field だけがステップ名と違う
    const withField = (field: string): BuiltSchema => ({
      ...schema,
      steps: { ...schema.steps, b: { ...schema.steps.b, field } },
    });

    it('既存の名前に変えると、エラーを表示して null を渡す', () => {
      const { onChange } = setup();

      rename(1, 'b');

      expect(onChange).toHaveBeenLastCalledWith(null);
      expect(screen.getByLabelText('ステップ 1 の名前')).toHaveValue('b');
      expect(
        screen.getByLabelText('ステップ 1 の名前'),
      ).toHaveAccessibleDescription(
        'ほかのステップと名前が重複しています。別の名前にしてください。',
      );
    });

    it('入力の途中で重複しても、続けて別の名前にすれば全ての質問が残る', () => {
      const { lastSchema } = setup();

      rename(1, 'b');
      rename(1, 'b2');

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(lastSchema()).toEqual({
        startStep: 'b2',
        steps: {
          b2: { type: 'text', prompt: 'Q1', field: 'b2', next: 'b' },
          b: schema.steps.b,
          done: schema.steps.done,
        },
      });
    });

    it('画面に出ない完了ステップの名前との重複もエラーにする', () => {
      const { onChange } = setup();

      rename(1, 'done');

      expect(onChange).toHaveBeenLastCalledWith(null);
      expect(screen.getByRole('alert')).toHaveTextContent(
        '「done」は完了メッセージが使っている名前です。',
      );
    });

    it('名前が違っても、変えた名前が別のステップの field と重なればエラーにする', () => {
      const { onChange } = setup(withField('氏名'));

      rename(1, '氏名');

      expect(onChange).toHaveBeenLastCalledWith(null);
      expect(screen.getAllByRole('alert')[0]).toHaveTextContent(
        '回答の保存先「氏名」がほかのステップと重複しています。',
      );
    });

    it('追加したステップは、既存の field と重ならない番号になる', () => {
      const { lastSchema } = setup(withField('ステップ3'));

      fireEvent.click(
        screen.getByRole('button', { name: '新しいステップを追加' }),
      );

      const built = lastSchema();
      expect(Object.keys(built.steps)).toEqual(['a', 'b', 'ステップ4', 'done']);
      expect(built.steps['ステップ4']?.field).toBe('ステップ4');
      expect(built.steps.b?.field).toBe('ステップ3');
    });
  });
});
