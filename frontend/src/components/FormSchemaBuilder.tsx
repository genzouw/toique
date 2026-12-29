import { useId, useState } from 'react';
import { Plus, Trash2, ChevronUp, ChevronDown } from 'lucide-react';
import { ICON_SIZE } from '../lib/icon-size';

type StepType = 'choice' | 'text' | 'end';

type Choice = { label: string; value: string };

type StepDef = {
  id: string;
  type: StepType;
  prompt: string;
  field: string;
  choices: Choice[];
  thanks: string;
};

type FormSchema = {
  startStep: string;
  steps: Record<string, unknown>;
};

/**
 * ビジュアルフォームビルダー
 * ステップを上から順に定義し、最後は完了ステップで終わる
 * 内部でJSON schemaを組み立て、onChange で親に渡す
 * 名前や field が重複している間は、質問や回答が失われる schema になるため null を渡す
 * 分岐など、一列に並べると失われる内容を含む schema では、編集欄を出さず onChange も呼ばない
 */
export default function FormSchemaBuilder({
  schema,
  onChange,
}: {
  schema: FormSchema;
  onChange: (schema: FormSchema | null) => void;
}) {
  const [steps, setSteps] = useState<StepDef[]>(() => parseSchema(schema));
  // 名前が空など、入力途中の schema で編集欄が閉じないよう、読み込んだときの schema だけで判定する
  const [editable] = useState(() => keepsFlow(schema, steps));
  const idPrefix = useId();

  function update(newSteps: StepDef[]) {
    setSteps(newSteps);
    const hasDuplicate = newSteps.some((_, i) =>
      findDuplicateError(newSteps, i),
    );
    onChange(hasDuplicate ? null : buildSchema(newSteps));
  }

  function addStep() {
    const endIdx = steps.findIndex((s) => s.type === 'end');
    // ステップ名は保存用スキーマのキー、field は回答のキーになるため、どちらにも使われていない番号を選ぶ
    const usedNames = new Set(steps.flatMap((s) => [s.id, answerKey(s)]));
    let n = steps.length;
    while (usedNames.has(`ステップ${n}`)) n++;
    const newId = `ステップ${n}`;
    const newStep: StepDef = {
      id: newId,
      type: 'text',
      prompt: '',
      field: newId,
      choices: [],
      thanks: '',
    };
    const newSteps = [...steps];
    if (endIdx >= 0) {
      newSteps.splice(endIdx, 0, newStep);
    } else {
      newSteps.push(newStep);
    }
    update(newSteps);
  }

  function removeStep(idx: number) {
    if (steps[idx]?.type === 'end') return;
    update(steps.filter((_, i) => i !== idx));
  }

  function moveStep(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    const current = steps[idx];
    const other = steps[target];
    if (!current || !other) return;
    if (current.type === 'end' || other.type === 'end') return;
    const newSteps = [...steps];
    newSteps[idx] = other;
    newSteps[target] = current;
    update(newSteps);
  }

  /** idx 番目のステップを fn の戻り値に差し替える。該当するステップが無ければ何もしない */
  function replaceStep(idx: number, fn: (step: StepDef) => StepDef) {
    const current = steps[idx];
    if (!current) return;
    update(steps.map((s, i) => (i === idx ? fn(current) : s)));
  }

  function updateStep(idx: number, patch: Partial<StepDef>) {
    replaceStep(idx, (current) => {
      const next = { ...current, ...patch };
      // type変更時にidとfieldを同期
      if (patch.type === 'choice' && !current.choices.length) {
        next.choices = [{ label: '', value: '' }];
      }
      if (patch.id !== undefined) {
        next.field = patch.id;
      }
      return next;
    });
  }

  function updateChoice(
    stepIdx: number,
    choiceIdx: number,
    patch: Partial<Choice>,
  ) {
    replaceStep(stepIdx, (step) => {
      const choices = step.choices.map((c, i) =>
        i === choiceIdx ? { ...c, ...patch } : c,
      );
      // labelとvalueを同期
      const target = choices[choiceIdx];
      if (patch.label !== undefined && target && !target.value) {
        target.value = patch.label;
      }
      return { ...step, choices };
    });
  }

  function addChoice(stepIdx: number) {
    replaceStep(stepIdx, (step) => ({
      ...step,
      choices: [...step.choices, { label: '', value: '' }],
    }));
  }

  function removeChoice(stepIdx: number, choiceIdx: number) {
    replaceStep(stepIdx, (step) => ({
      ...step,
      choices: step.choices.filter((_, i) => i !== choiceIdx),
    }));
  }

  const duplicateErrors = steps.map((_, i) => findDuplicateError(steps, i));
  const errorId = (idx: number) => `${idPrefix}-duplicate-${idx}`;

  if (!editable) {
    return (
      <p className="border border-slate-200 rounded-lg p-4 bg-slate-50 text-sm text-slate-700">
        このフォームには、ビジュアルタブで表せない分岐やステップがあります。編集すると失われるため、JSON
        タブで編集してください。
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {steps.map((step, idx) => (
        <div
          key={idx}
          className="border border-slate-200 rounded-lg p-4 bg-slate-50"
        >
          <div className="flex items-center gap-2 mb-3">
            {step.type !== 'end' && (
              <div className="flex flex-col">
                <button
                  onClick={() => moveStep(idx, -1)}
                  disabled={idx === 0}
                  className="text-slate-400 hover:text-slate-700 disabled:opacity-30 rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-1 transition-colors"
                  title={
                    idx === 0 ? '最初のステップは上へ移動できません' : '上へ'
                  }
                  aria-label={
                    idx === 0
                      ? '最初のステップは上へ移動できません'
                      : 'ステップを上へ移動'
                  }
                >
                  <ChevronUp size={ICON_SIZE.sm} aria-hidden="true" />
                </button>
                <button
                  onClick={() => moveStep(idx, 1)}
                  disabled={
                    idx >= steps.length - 1 || steps[idx + 1]?.type === 'end'
                  }
                  className="text-slate-400 hover:text-slate-700 disabled:opacity-30 rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-1 transition-colors"
                  title={
                    idx >= steps.length - 1 || steps[idx + 1]?.type === 'end'
                      ? 'これ以上下へ移動できません'
                      : '下へ'
                  }
                  aria-label={
                    idx >= steps.length - 1 || steps[idx + 1]?.type === 'end'
                      ? 'これ以上下へ移動できません'
                      : 'ステップを下へ移動'
                  }
                >
                  <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
                </button>
              </div>
            )}
            <span className="text-xs font-medium text-slate-500 bg-slate-200 px-2 py-0.5 rounded">
              {idx + 1}
            </span>

            {step.type !== 'end' ? (
              <input
                value={step.id}
                onChange={(e) => updateStep(idx, { id: e.target.value })}
                placeholder="ステップ名"
                aria-label={`ステップ ${idx + 1} の名前`}
                aria-invalid={Boolean(duplicateErrors[idx])}
                aria-describedby={
                  duplicateErrors[idx] ? errorId(idx) : undefined
                }
                className="flex-1 px-2 py-1 border border-slate-300 aria-invalid:border-red-400 rounded text-sm font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-1"
              />
            ) : (
              <span className="flex-1 text-sm font-medium text-slate-700">
                完了メッセージ
              </span>
            )}

            {step.type !== 'end' && (
              <>
                <div className="relative">
                  <select
                    value={step.type}
                    onChange={(e) =>
                      updateStep(idx, { type: e.target.value as StepType })
                    }
                    aria-label={`ステップ ${idx + 1} の種類`}
                    className="text-xs px-2 py-1 border border-slate-300 rounded appearance-none pr-6 bg-white focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-1"
                  >
                    <option value="text">テキスト入力</option>
                    <option value="choice">選択肢</option>
                  </select>
                  <ChevronDown
                    size={ICON_SIZE.xs}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 pointer-events-none text-slate-400"
                    aria-hidden="true"
                  />
                </div>
                <button
                  onClick={() => removeStep(idx)}
                  className="p-1 text-red-500 hover:bg-red-50 rounded focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-1 transition-colors"
                  title="削除"
                  aria-label="ステップを削除"
                >
                  <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                </button>
              </>
            )}
          </div>

          {duplicateErrors[idx] && (
            <div
              id={errorId(idx)}
              role="alert"
              className="mb-3 text-xs text-red-600"
            >
              {duplicateErrors[idx]}
            </div>
          )}

          {step.type === 'end' ? (
            <textarea
              value={step.thanks}
              onChange={(e) => updateStep(idx, { thanks: e.target.value })}
              placeholder="お問い合わせありがとうございました。"
              aria-label="完了メッセージ"
              rows={2}
              className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
            />
          ) : (
            <>
              <input
                value={step.prompt}
                onChange={(e) => updateStep(idx, { prompt: e.target.value })}
                placeholder="LINEで表示する質問文"
                aria-label={`ステップ ${idx + 1} の質問文`}
                className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
              />

              {step.type === 'choice' && (
                <div className="mt-3 space-y-2 pl-4 border-l-2 border-slate-200">
                  <div className="text-xs text-slate-500">選択肢</div>
                  {step.choices.map((choice, ci) => (
                    <div key={ci} className="flex gap-2 items-center">
                      <input
                        value={choice.label}
                        onChange={(e) =>
                          updateChoice(idx, ci, {
                            label: e.target.value,
                            value: e.target.value,
                          })
                        }
                        placeholder={`選択肢 ${ci + 1}`}
                        aria-label={`ステップ ${idx + 1} の選択肢 ${ci + 1}`}
                        className="flex-1 px-2 py-1 border border-slate-300 rounded text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-1"
                      />
                      <button
                        onClick={() => removeChoice(idx, ci)}
                        disabled={step.choices.length <= 1}
                        className="p-1 text-red-400 hover:text-red-600 disabled:opacity-30 rounded focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-1 transition-colors"
                        title={
                          step.choices.length <= 1
                            ? '選択肢は1つ以上必要です'
                            : '削除'
                        }
                        aria-label={
                          step.choices.length <= 1
                            ? '選択肢は1つ以上必要です'
                            : '選択肢を削除'
                        }
                      >
                        <Trash2 size={ICON_SIZE.xs} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                  <button
                    onClick={() => addChoice(idx)}
                    aria-label={`ステップ ${idx + 1} に選択肢を追加`}
                    className="text-xs text-slate-600 hover:text-slate-900 flex items-center gap-1 rounded focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-1 transition-colors p-1"
                  >
                    <Plus size={ICON_SIZE.xs} aria-hidden="true" /> 選択肢を追加
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ))}

      <button
        onClick={addStep}
        aria-label="新しいステップを追加"
        className="w-full py-2 border-2 border-dashed border-slate-300 rounded-lg text-sm text-slate-600 hover:border-slate-400 hover:text-slate-900 flex items-center justify-center gap-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 transition-colors"
      >
        <Plus size={ICON_SIZE.sm} aria-hidden="true" /> ステップを追加
      </button>
    </div>
  );
}

/** 回答を保存するときのキー */
function answerKey(step: StepDef): string {
  return step.field || step.id;
}

/** idx 番目の質問の名前か field がほかのステップと重複していれば、画面に出す文言を返す */
function findDuplicateError(steps: StepDef[], idx: number): string | null {
  const step = steps[idx];
  if (!step || step.type === 'end') return null;
  const others = steps.filter((_, i) => i !== idx);

  const sameName = others.find((s) => s.id === step.id);
  if (sameName) {
    // 完了ステップの名前は画面に出ないため、何と重複したかを伝える
    return sameName.type === 'end'
      ? `「${step.id}」は完了メッセージが使っている名前です。別の名前にしてください。`
      : 'ほかのステップと名前が重複しています。別の名前にしてください。';
  }
  if (
    others.some((s) => s.type !== 'end' && answerKey(s) === answerKey(step))
  ) {
    return `回答の保存先「${answerKey(step)}」がほかのステップと重複しています。どちらかのステップ名を変えてください。`;
  }
  return null;
}

/** JSON schema → ビジュアルビルダーの内部表現に変換 */
function parseSchema(schema: FormSchema): StepDef[] {
  const steps: StepDef[] = [];
  const visited = new Set<string>();
  const stepsMap = (schema.steps ?? {}) as Record<
    string,
    Record<string, unknown>
  >;

  let current: string | null = schema.startStep;
  while (current && !visited.has(current)) {
    visited.add(current);
    const s: Record<string, unknown> | undefined = stepsMap[current];
    if (!s) break;

    if (s.type === 'end') {
      steps.push({
        id: current,
        type: 'end',
        prompt: '',
        field: '',
        choices: [],
        thanks: (s.thanks as string) || '',
      });
      break;
    }

    const def: StepDef = {
      id: current,
      type: s.type as StepType,
      prompt: (s.prompt as string) || '',
      field: (s.field as string) || current,
      choices: [],
      thanks: '',
    };

    if (s.type === 'choice') {
      const choices: Array<Record<string, string>> =
        (s.choices as Array<Record<string, string>>) || [];
      def.choices = choices.map((c: Record<string, string>) => ({
        label: c.label ?? '',
        value: c.value ?? '',
      }));
      // choice の next は全て同じ先を想定 (ビジュアルモードでは直列)
      current = choices[0]?.next ?? null;
    } else {
      current = (s.next as string) ?? null;
    }

    steps.push(def);
  }

  // end ステップがなければ追加
  if (!steps.some((s) => s.type === 'end')) {
    steps.push({
      id: '完了',
      type: 'end',
      prompt: '',
      field: '',
      choices: [],
      thanks: 'お問い合わせありがとうございました。',
    });
  }

  return steps;
}

/**
 * steps から組み立て直しても、schema のステップが増減せず、それぞれの行き先と完了メッセージが残るか
 * 選択肢が空の質問で走査が止まると parseSchema が完了ステップを補うため、増えていないことと、
 * 同じ名前の完了ステップの文言を置き換えていないことも確かめる
 */
function keepsFlow(schema: FormSchema, steps: StepDef[]): boolean {
  const rebuilt = buildSchema(steps).steps;
  const originals = Object.entries(schema.steps ?? {});
  if (originals.length !== Object.keys(rebuilt).length) return false;
  return originals.every(([id, step]) => {
    if (!Object.hasOwn(rebuilt, id)) return false;
    const before = nextIds(step);
    const after = nextIds(rebuilt[id]);
    return (
      endThanks(step) === endThanks(rebuilt[id]) &&
      before.length === after.length &&
      before.every((next, i) => next === after[i])
    );
  });
}

/** 完了ステップの文言。完了ステップでなければ null */
function endThanks(step: unknown): unknown {
  const { type, thanks } = step as { type?: unknown; thanks?: unknown };
  return type === 'end' ? thanks || '' : null;
}

/** ステップの行き先。choice は選択肢の順に並べる */
function nextIds(step: unknown): unknown[] {
  const { type, next, choices } = step as {
    type?: unknown;
    next?: unknown;
    choices?: { next?: unknown }[];
  };
  if (type === 'choice') return (choices ?? []).map((c) => c.next);
  return type === 'end' ? [] : [next];
}

/** ビジュアルビルダーの内部表現 → JSON schema に変換 */
function buildSchema(steps: StepDef[]): FormSchema {
  const result: Record<string, unknown> = {};

  for (const [i, s] of steps.entries()) {
    const nextId = steps[i + 1]?.id;

    if (s.type === 'end') {
      result[s.id] = { type: 'end', thanks: s.thanks };
    } else if (s.type === 'choice') {
      result[s.id] = {
        type: 'choice',
        prompt: s.prompt,
        field: answerKey(s),
        choices: s.choices.map((c) => ({
          label: c.label,
          value: c.value || c.label,
          next: nextId ?? '',
        })),
      };
    } else {
      result[s.id] = {
        type: 'text',
        prompt: s.prompt,
        field: answerKey(s),
        next: nextId ?? '',
      };
    }
  }

  return {
    startStep: steps[0]?.id ?? '',
    steps: result,
  };
}
