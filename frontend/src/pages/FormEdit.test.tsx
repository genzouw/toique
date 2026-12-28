import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi } from 'vitest';
import FormEdit from './FormEdit';
import { api, ApiError } from '../lib/api';
import { INDUSTRIES } from '../lib/industries';

// ApiError は本物を使い、画面が instanceof で判定できるようにする
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: {
    listChannels: vi.fn().mockResolvedValue([]),
    getForm: vi.fn(),
    createForm: vi.fn().mockResolvedValue({ id: 'form-1' }),
  },
}));

describe('FormEdit', () => {
  it('shows error message when typing invalid JSON', async () => {
    render(
      <MemoryRouter>
        <FormEdit />
      </MemoryRouter>,
    );

    // Wait for the component to load
    await screen.findByText('新規フォーム');

    // Switch to JSON tab
    const jsonTab = screen.getByRole('tab', { name: 'JSON' });
    fireEvent.click(jsonTab);

    // Find the textarea for JSON edit by aria-label
    const textarea = screen.getByRole('textbox', {
      name: 'JSON schema editor',
    });
    expect(textarea).toBeInTheDocument();

    // Type invalid JSON
    fireEvent.change(textarea, { target: { value: '{a:}' } });

    // Verify error message is shown
    expect(screen.getByText('JSON の構文が不正です')).toBeInTheDocument();

    // Type valid JSON
    fireEvent.change(textarea, { target: { value: '{"a": 1}' } });

    // Verify error message disappears
    expect(screen.queryByText('JSON の構文が不正です')).not.toBeInTheDocument();
  });

  it('ステップ名が重複している間は、保存と JSON タブへの切り替えを止める', async () => {
    vi.mocked(api.listChannels).mockResolvedValueOnce([
      { id: 'ch-1', displayName: 'チャネル1' },
    ] as Awaited<ReturnType<typeof api.listChannels>>);
    render(
      <MemoryRouter>
        <FormEdit />
      </MemoryRouter>,
    );
    await screen.findByText('新規フォーム');
    fireEvent.change(screen.getByLabelText('表示名'), {
      target: { value: '査定' },
    });
    const save = screen.getByRole('button', { name: '保存' });
    const jsonTab = screen.getByRole('tab', { name: 'JSON' });
    const stepName = screen.getByLabelText('ステップ 1 の名前');
    expect(save).toBeEnabled();

    fireEvent.change(stepName, { target: { value: 'ブランド' } });
    expect(save).toBeDisabled();
    expect(save).toHaveAttribute('title', 'ステップの重複を直してください');
    fireEvent.click(jsonTab);
    expect(jsonTab).toHaveAttribute('aria-selected', 'false');
    expect(jsonTab).toHaveAttribute('aria-disabled', 'true');
    const visualTab = screen.getByRole('tab', { name: 'ビジュアル' });
    visualTab.focus();
    for (const key of ['ArrowRight', 'ArrowLeft', 'End']) {
      fireEvent.keyDown(visualTab, { key });
      expect(visualTab).toHaveFocus();
    }

    fireEvent.change(stepName, { target: { value: 'ブランド区分' } });
    expect(save).toBeEnabled();
    expect(jsonTab).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(jsonTab);
    expect(jsonTab).toHaveAttribute('aria-selected', 'true');
    const json = screen.getByRole<HTMLTextAreaElement>('textbox', {
      name: 'JSON schema editor',
    });
    expect(Object.keys(JSON.parse(json.value).steps)).toEqual([
      'ブランド区分',
      'ブランド',
      'お名前',
      '完了',
    ]);
  });

  it('shows specific error message when switching to visual tab with invalid JSON', async () => {
    render(
      <MemoryRouter>
        <FormEdit />
      </MemoryRouter>,
    );
    await screen.findByText('新規フォーム');

    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }));
    const textarea = screen.getByRole('textbox', {
      name: 'JSON schema editor',
    });

    fireEvent.change(textarea, { target: { value: '{' } });
    fireEvent.click(screen.getByRole('tab', { name: 'ビジュアル' }));

    expect(
      screen.getByText(
        'JSON の構文が不正です。修正してからビジュアルモードに切り替えてください。',
      ),
    ).toBeInTheDocument();
  });

  it.each([
    {
      where: 'startStep',
      schema: {
        startStep: 'constructor',
        steps: { done: { type: 'end', thanks: 't' } },
      },
      message: 'startStep "constructor" が steps に存在しません',
    },
    {
      where: 'text の next',
      schema: {
        startStep: 'q1',
        steps: {
          q1: { type: 'text', prompt: 'p', field: 'f', next: 'constructor' },
          done: { type: 'end', thanks: 't' },
        },
      },
      message: 'ステップ "q1" の next "constructor" が steps に存在しません',
    },
    {
      where: 'choice の next',
      schema: {
        startStep: 'q1',
        steps: {
          q1: {
            type: 'choice',
            prompt: 'p',
            field: 'f',
            choices: [{ label: 'A', value: 'a', next: 'constructor' }],
          },
          done: { type: 'end', thanks: 't' },
        },
      },
      message:
        'ステップ "q1" の選択肢 "A" の next "constructor" が steps に存在しません',
    },
  ])(
    '$where に継承したプロパティ名を書いたスキーマは保存前に弾く',
    async ({ schema, message }) => {
      vi.mocked(api.listChannels).mockResolvedValueOnce([
        { id: 'ch-1', displayName: 'チャネル' } as Awaited<
          ReturnType<typeof api.listChannels>
        >[number],
      ]);
      render(
        <MemoryRouter>
          <FormEdit />
        </MemoryRouter>,
      );
      await screen.findByText('新規フォーム');

      fireEvent.change(screen.getByLabelText('表示名'), {
        target: { value: 'テスト' },
      });
      fireEvent.click(screen.getByRole('tab', { name: 'JSON' }));
      fireEvent.change(
        screen.getByRole('textbox', { name: 'JSON schema editor' }),
        { target: { value: JSON.stringify(schema) } },
      );
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      expect(
        await screen.findByText(`スキーマ検証エラー: ${message}`),
      ).toBeInTheDocument();
    },
  );

  it.each([
    {
      name: '作成上限の 403 は API の文言だけを表示する',
      status: 403,
      error: 'フォームの作成上限に達しています',
      message: 'フォームの作成上限に達しています',
    },
    {
      name: '500 は従来どおりステータスと本文を表示する',
      status: 500,
      error: 'Internal Server Error',
      message: 'API error: 500 {"error":"Internal Server Error"}',
    },
  ])('$name', async ({ status, error, message }) => {
    vi.mocked(api.listChannels).mockResolvedValueOnce([
      { id: 'ch-1', displayName: 'チャネル' } as Awaited<
        ReturnType<typeof api.listChannels>
      >[number],
    ]);
    vi.mocked(api.createForm).mockRejectedValueOnce(
      new ApiError(status, JSON.stringify({ error })),
    );
    render(
      <MemoryRouter>
        <FormEdit />
      </MemoryRouter>,
    );
    await screen.findByText('新規フォーム');

    fireEvent.change(screen.getByLabelText('表示名'), {
      target: { value: 'テスト' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole('alert').textContent).toBe(message);
  });

  it.each(INDUSTRIES)(
    '$slug のテンプレート例は JSON タブに貼り付けて保存できる',
    async ({ formTemplateExample, triggerKeyword }) => {
      vi.mocked(api.createForm).mockClear();
      vi.mocked(api.listChannels).mockResolvedValueOnce([
        { id: 'ch-1', displayName: 'チャネル' } as Awaited<
          ReturnType<typeof api.listChannels>
        >[number],
      ]);
      render(
        <MemoryRouter>
          <FormEdit />
        </MemoryRouter>,
      );
      await screen.findByText('新規フォーム');

      fireEvent.change(screen.getByLabelText('表示名'), {
        target: { value: 'テスト' },
      });
      fireEvent.change(screen.getByLabelText('トリガーキーワード'), {
        target: { value: triggerKeyword },
      });
      fireEvent.click(screen.getByRole('tab', { name: 'JSON' }));
      fireEvent.change(
        screen.getByRole('textbox', { name: 'JSON schema editor' }),
        { target: { value: formTemplateExample } },
      );
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      await vi.waitFor(() =>
        expect(api.createForm).toHaveBeenCalledWith(
          expect.objectContaining({
            triggerKeyword,
            schema: JSON.parse(formTemplateExample),
          }),
        ),
      );

      // 選択肢の上限は管理画面では検査せず、サーバー (backend/src/lib/forms/types.ts の
      // ChoiceStepSchema) が保存を拒否する
      const { steps } = JSON.parse(formTemplateExample) as {
        steps: Record<string, { choices?: { label: string }[] }>;
      };
      for (const { choices = [] } of Object.values(steps)) {
        expect(choices.length).toBeLessThanOrEqual(13);
        for (const { label } of choices) {
          expect(label.length).toBeLessThanOrEqual(20);
        }
      }
    },
  );
});
