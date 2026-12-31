import { useId } from 'react';
import type { Form, LineChannel } from '../../lib/api';
import type { BasicValues } from './useFormEditor';

/** 表示名・LINE チャネル・ステータス・トリガーキーワードの入力欄 */
export default function FormBasicFields({
  isNew,
  channels,
  values,
  onChange,
}: {
  isNew: boolean;
  channels: LineChannel[];
  values: BasicValues;
  onChange: (patch: Partial<BasicValues>) => void;
}) {
  const nameInputId = useId();
  const lineChannelInputId = useId();
  const lineChannelHintId = useId();
  const statusInputId = useId();
  const triggerInputId = useId();

  return (
    <>
      <Field label="表示名" htmlFor={nameInputId}>
        <input
          id={nameInputId}
          value={values.name}
          onChange={(e) => onChange({ name: e.target.value })}
          className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
        />
      </Field>

      <Field label="LINE チャネル" htmlFor={lineChannelInputId}>
        <select
          id={lineChannelInputId}
          value={values.lineChannelId}
          onChange={(e) => onChange({ lineChannelId: e.target.value })}
          disabled={!isNew}
          title={!isNew ? '作成後はチャネル変更できません' : undefined}
          // title だけではスクリーンリーダーへ非活性理由が確実に伝わらないため、
          // 可視の注記を aria-describedby で関連付ける
          aria-describedby={!isNew ? lineChannelHintId : undefined}
          className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm disabled:bg-slate-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
        >
          <option value="">選択してください</option>
          {channels.map((ch) => (
            <option key={ch.id} value={ch.id}>
              {ch.displayName}
            </option>
          ))}
        </select>
        {!isNew && (
          <div id={lineChannelHintId} className="text-xs text-slate-500 mt-1">
            作成後はチャネル変更できません
          </div>
        )}
      </Field>

      <Field label="ステータス" htmlFor={statusInputId}>
        <select
          id={statusInputId}
          value={values.status}
          onChange={(e) =>
            onChange({ status: e.target.value as Form['status'] })
          }
          className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
        >
          <option value="draft">下書き</option>
          <option value="published">公開中</option>
          <option value="archived">アーカイブ</option>
        </select>
        <div className="text-xs text-slate-500 mt-1">
          公開中の場合のみトリガーキーワードで起動します
        </div>
      </Field>

      <Field label="トリガーキーワード" htmlFor={triggerInputId}>
        <input
          id={triggerInputId}
          value={values.triggerKeyword}
          onChange={(e) => onChange({ triggerKeyword: e.target.value })}
          placeholder="例: 査定"
          className="w-full px-3 py-2 border border-slate-300 rounded-md text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
        />
      </Field>
    </>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="block">
      <label
        htmlFor={htmlFor}
        className="block text-sm font-medium text-slate-700"
      >
        {label}
      </label>
      <div className="mt-1">{children}</div>
    </div>
  );
}
