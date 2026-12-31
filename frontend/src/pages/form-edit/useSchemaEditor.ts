import { useCallback, useRef, useState } from 'react';
import {
  buildSchema,
  DEFAULT_SCHEMA,
  parseEditedJson,
  type FormSchema,
  type TabId,
} from './schema';

/** フォーム設計の状態と、ビジュアル / JSON タブの切り替え */
export function useSchemaEditor() {
  const [schemaObj, setSchemaObj] = useState(DEFAULT_SCHEMA as FormSchema);
  const [schemaJson, setSchemaJson] = useState(
    JSON.stringify(DEFAULT_SCHEMA, null, 2),
  );
  const [jsonError, setJsonError] = useState<string | null>(null);
  // FormSchemaBuilder は初回の schema からだけ内部状態を作るため、JSON の編集を反映するときは key を変えて作り直す
  const [builderKey, setBuilderKey] = useState(0);
  const jsonOnTabOpen = useRef('');
  const [tab, setTab] = useState<TabId>('visual');
  // 重複がある間、schemaObj は重複する前の内容のまま残るため、保存と JSON タブへの切り替えを止める
  const [hasDuplicateStep, setHasDuplicateStep] = useState(false);

  /** 読み込んだスキーマを反映する */
  const loadSchema = useCallback((schema: FormSchema) => {
    setSchemaObj(schema);
    setSchemaJson(JSON.stringify(schema, null, 2));
  }, []);

  // ビジュアルビルダーからの更新
  function handleBuilderChange(newSchema: Record<string, unknown> | null) {
    setHasDuplicateStep(newSchema === null);
    if (!newSchema) return;
    setSchemaObj(newSchema);
    setSchemaJson(JSON.stringify(newSchema, null, 2));
    setJsonError(null);
  }

  // JSONテキストからの更新
  function handleJsonChange(text: string) {
    setSchemaJson(text);
    try {
      const parsed = JSON.parse(text);
      setSchemaObj(parsed);
      setJsonError(null);
    } catch {
      setJsonError('JSON の構文が不正です');
    }
  }

  // タブ切替時にJSONからビジュアルへ同期し、切り替えたかどうかを返す
  function switchTab(newTab: TabId): boolean {
    if (hasDuplicateStep) return false;
    // JSON が編集されていなければ、検証に通らない入力途中のビジュアルの内容を残すため作り直さない
    if (
      newTab === 'visual' &&
      tab === 'json' &&
      schemaJson !== jsonOnTabOpen.current
    ) {
      const { schema: parsed, error } = parseEditedJson(schemaJson);
      if (!parsed) {
        setJsonError(error);
        return false;
      }
      setSchemaObj(parsed);
      setJsonError(null);
      setBuilderKey((key) => key + 1);
    }
    if (newTab === 'json' && tab === 'visual') {
      const json = JSON.stringify(schemaObj, null, 2);
      setSchemaJson(json);
      jsonOnTabOpen.current = json;
    }
    setTab(newTab);
    return true;
  }

  return {
    schemaObj,
    schemaJson,
    jsonError,
    builderKey,
    tab,
    hasDuplicateStep,
    loadSchema,
    buildSchema: () => buildSchema(tab, schemaJson, schemaObj),
    handleBuilderChange,
    handleJsonChange,
    switchTab,
  };
}

export type SchemaEditorState = ReturnType<typeof useSchemaEditor>;
