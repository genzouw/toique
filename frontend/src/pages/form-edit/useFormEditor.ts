import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, ApiError, type Form, type LineChannel } from '../../lib/api';
import { DEFAULT_SCHEMA, type FormSchema } from './schema';

export interface BasicValues {
  name: string;
  lineChannelId: string;
  status: Form['status'];
  triggerKeyword: string;
}

const INITIAL_VALUES: BasicValues = {
  name: '',
  lineChannelId: '',
  status: 'draft',
  triggerKeyword: '',
};

/** 保存に失敗したときに画面へ表示する文言 */
function toSaveErrorMessage(e: unknown): string {
  // 403 はプランの作成上限。利用者が直せる失敗なので、API の文言をそのまま見せる
  // 409 は別の画面による更新。読み込み直せば直せるので、同じく API の文言を見せる
  if (
    e instanceof ApiError &&
    (e.status === 403 || e.status === 409) &&
    e.serverError
  ) {
    return e.serverError;
  }
  return (e as Error).message;
}

/** 画面を開いたときの読み込み */
function useFormData(
  id: string | undefined,
  isNew: boolean,
  loadSchema: (schema: FormSchema) => void,
) {
  const [channels, setChannels] = useState<LineChannel[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [values, setValues] = useState(INITIAL_VALUES);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void (async () => {
      try {
        const [chs, f] = await Promise.all([
          api.listChannels(),
          isNew ? Promise.resolve(null) : api.getForm(id!),
        ]);
        setChannels(chs);
        if (f) {
          setForm(f);
          setValues({
            name: f.name,
            lineChannelId: f.lineChannelId,
            status: f.status,
            triggerKeyword: f.triggerKeyword ?? '',
          });
          loadSchema(f.schema ?? (DEFAULT_SCHEMA as FormSchema));
        } else if (chs[0]) {
          const lineChannelId = chs[0].id;
          setValues((current) => ({ ...current, lineChannelId }));
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    })();
  }, [id, isNew, loadSchema]);

  return {
    channels,
    form,
    setForm,
    values,
    setValues,
    error,
    setError,
    loading,
  };
}

/** formId が null なら作成し、それ以外は更新する */
async function saveForm(
  formId: string | null,
  form: Form | null,
  values: BasicValues,
  schema: FormSchema,
): Promise<Form> {
  const { name, lineChannelId, status } = values;
  const triggerKeyword = values.triggerKeyword.trim() || null;

  if (formId === null) {
    return api.createForm({
      name,
      lineChannelId,
      status,
      triggerKeyword,
      schema,
    });
  }
  // 版が分からないまま送ると、比較されずに書き込まれる
  if (!form) throw new Error('フォームを読み込み直してください');
  return api.updateForm(formId, {
    name,
    status,
    triggerKeyword,
    schema,
    version: form.version,
  });
}

/** フォームの読み込み・保存・削除と、基本項目の入力値 */
export function useFormEditor(
  id: string | undefined,
  loadSchema: (schema: FormSchema) => void,
  buildSchema: () => FormSchema,
) {
  // 新規フォームなら null
  const formId = !id || id === 'new' ? null : id;
  const isNew = formId === null;
  const navigate = useNavigate();
  const { setForm, setValues, setError, ...data } = useFormData(
    id,
    isNew,
    loadSchema,
  );
  const [saving, setSaving] = useState(false);

  const changeValues = (patch: Partial<BasicValues>) =>
    setValues((current) => ({ ...current, ...patch }));

  async function handleSave() {
    setSaving(true);
    setError(null);

    try {
      const saved = await saveForm(
        formId,
        data.form,
        data.values,
        buildSchema(),
      );
      if (isNew) {
        void navigate(`/forms/${saved.id}`, { replace: true });
      } else {
        // 次の保存で使う版を取り込む。取り込まないと 2 回目が 409 になる
        setForm(saved);
      }
    } catch (e) {
      setError(toSaveErrorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (formId === null) return;
    if (!confirm('削除してよろしいですか？')) return;
    try {
      await api.deleteForm(formId);
      void navigate('/forms', { replace: true });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return {
    ...data,
    isNew,
    changeValues,
    saving,
    handleSave,
    handleDelete,
  };
}
