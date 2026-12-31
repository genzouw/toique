import { useParams, Link } from 'react-router';
import { ChevronLeft, Trash2 } from 'lucide-react';
import { ICON_SIZE } from '../lib/icon-size';
import LoadingButton from '../components/LoadingButton';
import FormBasicFields from './form-edit/FormBasicFields';
import SchemaEditor from './form-edit/SchemaEditor';
import { useFormEditor, type BasicValues } from './form-edit/useFormEditor';
import { useSchemaEditor } from './form-edit/useSchemaEditor';

export default function FormEditRoute() {
  const { id } = useParams();
  // 別のフォームへ移動したら作り直す。同じ画面を使い回すと、前のフォームの内容や版、
  // 遅れて届いた応答が移動先に混ざり、そのまま保存される
  return <FormEdit key={id} />;
}

/** 保存ボタンを押せない理由。押せる場合は undefined */
function saveBlockedReason(
  { name, lineChannelId }: BasicValues,
  hasDuplicateStep: boolean,
  jsonError: string | null,
): string | undefined {
  if (!name) return '表示名を入力してください';
  if (!lineChannelId) return 'LINE チャネルを選択してください';
  if (hasDuplicateStep) return 'ステップの重複を直してください';
  if (jsonError) return 'JSON のエラーを修正してください';
  return undefined;
}

function FormEdit() {
  const { id } = useParams();
  const editor = useSchemaEditor();
  const {
    isNew,
    channels,
    form,
    values,
    changeValues,
    error,
    saving,
    loading,
    handleSave,
    handleDelete,
  } = useFormEditor(id, editor.loadSchema, editor.buildSchema);

  if (loading) {
    return <div className="text-sm text-slate-500">読み込み中…</div>;
  }

  const blockedReason = saveBlockedReason(
    values,
    editor.hasDuplicateStep,
    editor.jsonError,
  );

  return (
    <div>
      <Link
        to="/forms"
        className="inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900 focus-ring rounded-sm transition-colors"
      >
        <ChevronLeft size={ICON_SIZE.sm} aria-hidden="true" />
        フォーム一覧に戻る
      </Link>

      <div className="mt-3 flex items-start justify-between">
        <h1 className="text-2xl font-bold text-slate-900">
          {isNew ? '新規フォーム' : form?.name || 'フォーム編集'}
        </h1>
        {!isNew && (
          <button
            onClick={handleDelete}
            className="p-2 text-red-600 hover:bg-red-50 rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-1 transition-colors"
            title="フォームを削除"
            aria-label="フォームを削除"
          >
            <Trash2 size={ICON_SIZE.md} aria-hidden="true" />
          </button>
        )}
      </div>

      <div
        className={
          error ? 'mt-4 p-3 rounded-md bg-red-50 text-red-700 text-sm' : ''
        }
        role="alert"
      >
        {error}
      </div>

      <div className="mt-6 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <FormBasicFields
          isNew={isNew}
          channels={channels}
          values={values}
          onChange={changeValues}
        />

        {/* スキーマ編集: タブ切替 */}
        <SchemaEditor editor={editor} />

        <div className="flex justify-end">
          <LoadingButton
            onClick={handleSave}
            loading={saving}
            disabled={Boolean(blockedReason)}
            // LoadingButton は loading 中もボタンを非活性化するため、
            // saving を最優先にして実際の非活性理由と説明を一致させる
            title={saving ? '保存中です' : blockedReason}
            className="px-4 py-2 bg-slate-900 text-white text-sm rounded-md flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {saving ? '保存中…' : '保存'}
          </LoadingButton>
        </div>
      </div>
    </div>
  );
}
