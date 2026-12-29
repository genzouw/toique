import { act, render, screen, fireEvent } from '@testing-library/react';
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  type NavigateFunction,
} from 'react-router';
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
    updateForm: vi.fn(),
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

  it('field が重複した既存フォームを JSON タブで直すと、ビジュアルタブに反映されて保存できる', async () => {
    const schema = {
      startStep: 'q1',
      steps: {
        q1: { type: 'text', prompt: '質問1', field: '同じ', next: 'q2' },
        q2: { type: 'text', prompt: '質問2', field: '同じ', next: 'done' },
        done: { type: 'end', thanks: '完了' },
      },
    };
    vi.mocked(api.getForm).mockResolvedValueOnce({
      id: 'form-1',
      name: '査定',
      lineChannelId: 'ch-1',
      status: 'draft',
      triggerKeyword: null,
      schema,
    } as unknown as Awaited<ReturnType<typeof api.getForm>>);
    render(
      <MemoryRouter initialEntries={['/forms/form-1']}>
        <Routes>
          <Route path="/forms/:id" element={<FormEdit />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByLabelText('ステップ 1 の名前');

    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }));
    const fixed = structuredClone(schema);
    fixed.steps.q2.field = '別';
    fireEvent.change(
      screen.getByRole('textbox', { name: 'JSON schema editor' }),
      { target: { value: JSON.stringify(fixed) } },
    );
    fireEvent.click(screen.getByRole('tab', { name: 'ビジュアル' }));
    expect(
      screen.queryByText(/がほかのステップと重複しています/),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('ステップ 1 の質問文'), {
      target: { value: '直した質問1' },
    });
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }));
    const json = screen.getByRole<HTMLTextAreaElement>('textbox', {
      name: 'JSON schema editor',
    });
    expect(JSON.parse(json.value).steps.q2.field).toBe('別');
  });

  it('分岐のあるフォームは、表示名だけを変えて保存しても分岐が残る', async () => {
    const schema = {
      startStep: 'a',
      steps: {
        a: {
          type: 'choice',
          prompt: '質問1',
          field: 'a',
          choices: [
            { label: 'x', value: 'x', next: 'b' },
            { label: 'y', value: 'y', next: 'c' },
          ],
        },
        b: { type: 'text', prompt: '質問2', field: 'b', next: 'done' },
        c: { type: 'text', prompt: '質問3', field: 'c', next: 'done' },
        done: { type: 'end', thanks: '完了' },
      },
    };
    vi.mocked(api.getForm).mockResolvedValueOnce({
      id: 'form-1',
      name: '査定',
      lineChannelId: 'ch-1',
      status: 'draft',
      triggerKeyword: null,
      schema,
    } as unknown as Awaited<ReturnType<typeof api.getForm>>);
    render(
      <MemoryRouter initialEntries={['/forms/form-1']}>
        <Routes>
          <Route path="/forms/:id" element={<FormEdit />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(
      await screen.findByText(/JSON タブで編集してください/),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('表示名'), {
      target: { value: '査定 2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await vi.waitFor(() =>
      expect(api.updateForm).toHaveBeenCalledWith(
        'form-1',
        expect.objectContaining({ name: '査定 2', schema }),
      ),
    );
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

  describe('JSON タブからビジュアルタブへの切り替え', () => {
    const tab = (name: string) => screen.getByRole('tab', { name });
    const jsonEditor = () =>
      screen.getByRole<HTMLTextAreaElement>('textbox', {
        name: 'JSON schema editor',
        hidden: true,
      });
    const prompt = (n: number) =>
      screen.getByRole<HTMLInputElement>('textbox', {
        name: `ステップ ${n} の質問文`,
      });
    const twoSteps = {
      startStep: 'q1',
      steps: {
        q1: { type: 'text', prompt: 'JSON の質問1', field: 'q1', next: 'q2' },
        q2: { type: 'text', prompt: 'JSON の質問2', field: 'q2', next: 'done' },
        done: { type: 'end', thanks: 'JSON の完了文' },
      },
    };

    async function renderNewForm() {
      render(
        <MemoryRouter>
          <FormEdit />
        </MemoryRouter>,
      );
      await screen.findByText('新規フォーム');
    }

    function editJson(schema: unknown) {
      fireEvent.click(tab('JSON'));
      fireEvent.change(jsonEditor(), {
        target: { value: JSON.stringify(schema) },
      });
    }

    it('JSON の編集がビジュアルに反映され、続けて編集しても残る', async () => {
      await renderNewForm();

      editJson(twoSteps);
      fireEvent.click(tab('ビジュアル'));
      expect(prompt(1).value).toBe('JSON の質問1');
      expect(prompt(2).value).toBe('JSON の質問2');

      fireEvent.change(prompt(1), { target: { value: '画面で直した質問1' } });
      expect(JSON.parse(jsonEditor().value)).toEqual({
        ...twoSteps,
        steps: {
          ...twoSteps.steps,
          q1: { ...twoSteps.steps.q1, prompt: '画面で直した質問1' },
        },
      });
    });

    it('2 回目以降の JSON の編集も反映される', async () => {
      await renderNewForm();

      editJson(twoSteps);
      fireEvent.click(tab('ビジュアル'));
      editJson({
        ...twoSteps,
        steps: {
          ...twoSteps.steps,
          q1: { ...twoSteps.steps.q1, prompt: '2 回目の質問1' },
        },
      });
      fireEvent.click(tab('ビジュアル'));

      expect(prompt(1).value).toBe('2 回目の質問1');
    });

    it('JSON で分岐を足すと案内に変わり、分岐を無くすと編集欄に戻る', async () => {
      await renderNewForm();
      const branched = {
        ...twoSteps,
        steps: {
          ...twoSteps.steps,
          q1: {
            type: 'choice',
            prompt: 'JSON の質問1',
            field: 'q1',
            choices: [
              { label: 'x', value: 'x', next: 'q2' },
              { label: 'y', value: 'y', next: 'done' },
            ],
          },
        },
      };

      editJson(branched);
      fireEvent.click(tab('ビジュアル'));
      expect(
        screen.getByText(/JSON タブで編集してください/),
      ).toBeInTheDocument();
      expect(JSON.parse(jsonEditor().value)).toEqual(branched);

      editJson(twoSteps);
      fireEvent.click(tab('ビジュアル'));
      expect(prompt(1).value).toBe('JSON の質問1');
    });

    it('JSON を編集しなければ、入力途中のビジュアルの内容を保つ', async () => {
      await renderNewForm();
      const stepName = () =>
        screen.getByRole<HTMLInputElement>('textbox', {
          name: 'ステップ 1 の名前',
        });

      // 名前が空のスキーマは検証に通らず、作り直すとステップがビルダーから消える
      fireEvent.change(stepName(), { target: { value: '' } });
      fireEvent.click(tab('JSON'));
      fireEvent.click(tab('ビジュアル'));

      expect(tab('ビジュアル')).toHaveAttribute('aria-selected', 'true');
      expect(stepName().value).toBe('');
      expect(prompt(1).value).toBe('ご希望のカテゴリを選んでください');
    });

    it.each([
      { name: '構文エラー', text: '{' },
      { name: '検証エラー', text: 'null' },
    ])(
      '$name で矢印キーの切り替えを拒否したら、フォーカスを移さない',
      async ({ text }) => {
        await renderNewForm();

        fireEvent.click(tab('JSON'));
        fireEvent.change(jsonEditor(), { target: { value: text } });
        tab('JSON').focus();
        fireEvent.keyDown(tab('JSON'), { key: 'ArrowLeft' });

        expect(tab('JSON')).toHaveAttribute('aria-selected', 'true');
        expect(tab('JSON')).toHaveFocus();
      },
    );

    it('矢印キーで切り替えられたら、フォーカスも移す', async () => {
      await renderNewForm();

      editJson(twoSteps);
      tab('JSON').focus();
      fireEvent.keyDown(tab('JSON'), { key: 'ArrowLeft' });

      expect(tab('ビジュアル')).toHaveAttribute('aria-selected', 'true');
      expect(tab('ビジュアル')).toHaveFocus();
    });

    it.each([
      {
        name: 'スキーマが null',
        schema: null,
        message: 'スキーマはオブジェクトで指定してください',
      },
      {
        name: 'ステップが null',
        schema: { startStep: 'q1', steps: { q1: null } },
        message: 'ステップ "q1" はオブジェクトで指定してください',
      },
      {
        name: '選択肢が null',
        schema: {
          startStep: 'q1',
          steps: {
            q1: { type: 'choice', prompt: 'p', field: 'f', choices: [null] },
          },
        },
        message: 'ステップ "q1" の選択肢はオブジェクトで指定してください',
      },
      {
        name: 'next の参照先が無い',
        schema: {
          ...twoSteps,
          steps: {
            ...twoSteps.steps,
            q1: { ...twoSteps.steps.q1, next: 'q9' },
          },
        },
        message: 'ステップ "q1" の next "q9" が steps に存在しません',
      },
    ])(
      '$name の JSON では切り替えず、理由を表示する',
      async ({ schema, message }) => {
        await renderNewForm();

        editJson(schema);
        expect(jsonEditor()).toHaveAttribute('aria-invalid', 'false');
        const alerts = screen.getAllByRole('alert');
        fireEvent.click(tab('ビジュアル'));

        expect(tab('JSON')).toHaveAttribute('aria-selected', 'true');
        const expected = `スキーマ検証エラー: ${message}。修正してからビジュアルモードに切り替えてください。`;
        // 拒否理由は、切り替える前からある通知領域に入る
        expect(alerts).toContain(screen.getByText(expected));
        expect(jsonEditor()).toHaveAttribute('aria-invalid', 'true');
        expect(jsonEditor()).toHaveAccessibleDescription(expected);
        expect(JSON.parse(jsonEditor().value)).toEqual(schema);
      },
    );
  });

  const savedForm = {
    id: 'form-1',
    name: '査定',
    lineChannelId: 'ch-1',
    status: 'draft',
    triggerKeyword: null,
    schema: {
      startStep: 'done',
      steps: { done: { type: 'end', thanks: '完了' } },
    },
    version: 1,
  } as unknown as Awaited<ReturnType<typeof api.getForm>>;

  it('保存の応答の版を次の保存で送り、409 では API の文言を表示して入力を残す', async () => {
    vi.mocked(api.updateForm).mockReset();
    vi.mocked(api.updateForm)
      .mockResolvedValueOnce({ ...savedForm, version: 2 })
      .mockRejectedValueOnce(
        new ApiError(409, JSON.stringify({ error: '別の画面で更新' })),
      );
    vi.mocked(api.getForm).mockResolvedValueOnce(savedForm);
    render(
      <MemoryRouter initialEntries={['/forms/form-1']}>
        <Routes>
          <Route path="/forms/:id" element={<FormEdit />} />
        </Routes>
      </MemoryRouter>,
    );
    const save = await screen.findByRole('button', { name: '保存' });

    fireEvent.click(save);
    await vi.waitFor(() => expect(save).toBeEnabled());
    fireEvent.change(screen.getByLabelText('表示名'), {
      target: { value: '査定 2' },
    });
    fireEvent.click(save);

    expect(await screen.findByText('別の画面で更新')).toBeInTheDocument();
    expect(screen.getByLabelText('表示名')).toHaveValue('査定 2');
    expect(
      vi.mocked(api.updateForm).mock.calls.map(([, input]) => input.version),
    ).toEqual([1, 2]);
  });

  /** テストから画面を移動できるように、編集画面の横で navigate を取り出して描画する */
  function renderWithNavigate(path: string) {
    let navigate!: NavigateFunction;
    function CaptureNavigate() {
      navigate = useNavigate();
      return null;
    }
    render(
      <MemoryRouter initialEntries={[path]}>
        <CaptureNavigate />
        <Routes>
          <Route path="/forms/:id" element={<FormEdit />} />
        </Routes>
      </MemoryRouter>,
    );
    return (to: string) => act(async () => void (await navigate(to)));
  }

  const otherForm = { ...savedForm, id: 'form-2', name: '別', version: 7 };

  it('新規作成の直後は読み込み終わるまで保存できず、別のフォームから戻っても取得し直す', async () => {
    vi.mocked(api.updateForm).mockReset();
    vi.mocked(api.updateForm).mockResolvedValue({ ...savedForm, version: 2 });
    vi.mocked(api.listChannels).mockResolvedValue([
      { id: 'ch-1', displayName: 'チャネル1' },
    ] as Awaited<ReturnType<typeof api.listChannels>>);
    vi.mocked(api.createForm).mockResolvedValueOnce(savedForm);
    let resolveCreated!: (f: typeof savedForm) => void;
    vi.mocked(api.getForm).mockReset();
    vi.mocked(api.getForm)
      .mockReturnValueOnce(new Promise((r) => (resolveCreated = r)))
      .mockResolvedValueOnce(otherForm)
      .mockResolvedValueOnce(savedForm);
    const go = renderWithNavigate('/forms/new');
    await screen.findByText('新規フォーム');
    fireEvent.change(screen.getByLabelText('表示名'), {
      target: { value: '査定' },
    });

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    // 再取得の反映が保存より後になると版が戻るため、反映までは保存させない
    await screen.findByText('読み込み中…');
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    await act(async () => resolveCreated(savedForm));

    await go('/forms/form-2');
    expect(await screen.findByLabelText('表示名')).toHaveValue('別');
    await go('/forms/form-1');
    expect(await screen.findByLabelText('表示名')).toHaveValue('査定');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await vi.waitFor(() =>
      expect(api.updateForm).toHaveBeenCalledWith(
        'form-1',
        expect.objectContaining({ name: '査定', version: 1 }),
      ),
    );
  });

  it('保存中に別のフォームへ移動しても、遅れて届いた応答を移動先に反映しない', async () => {
    vi.mocked(api.getForm).mockReset();
    vi.mocked(api.getForm)
      .mockResolvedValueOnce(savedForm)
      .mockResolvedValueOnce(otherForm);
    let resolveSave!: (f: typeof savedForm) => void;
    vi.mocked(api.updateForm).mockReset();
    vi.mocked(api.updateForm)
      .mockReturnValueOnce(new Promise((r) => (resolveSave = r)))
      .mockResolvedValueOnce({ ...otherForm, version: 8 });
    const go = renderWithNavigate('/forms/form-1');
    fireEvent.click(await screen.findByRole('button', { name: '保存' }));

    await go('/forms/form-2');
    await screen.findByRole('heading', { name: '別' });
    await act(async () => resolveSave({ ...savedForm, version: 2 }));
    expect(screen.getByRole('heading', { name: '別' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await vi.waitFor(() =>
      expect(api.updateForm).toHaveBeenLastCalledWith(
        'form-2',
        expect.objectContaining({ version: 7 }),
      ),
    );
  });
});
