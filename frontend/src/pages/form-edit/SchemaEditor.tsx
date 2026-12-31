import { useId, useRef } from 'react';
import FormSchemaBuilder from '../../components/FormSchemaBuilder';
import type { TabId } from './schema';
import type { SchemaEditorState } from './useSchemaEditor';

const TAB_ORDER: TabId[] = ['visual', 'json'];
const TAB_LABELS: Record<TabId, string> = {
  visual: 'ビジュアル',
  json: 'JSON',
};

/** フォーム設計のタブ（ビジュアル / JSON） */
export default function SchemaEditor({
  editor,
}: {
  editor: SchemaEditorState;
}) {
  const {
    schemaObj,
    schemaJson,
    jsonError,
    builderKey,
    tab,
    hasDuplicateStep,
    handleBuilderChange,
    handleJsonChange,
    switchTab,
  } = editor;
  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    visual: null,
    json: null,
  });
  const jsonErrorId = useId();

  function handleTabKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    const currentIndex = TAB_ORDER.indexOf(tab);
    let nextIndex: number;
    switch (e.key) {
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + TAB_ORDER.length) % TAB_ORDER.length;
        break;
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % TAB_ORDER.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = TAB_ORDER.length - 1;
        break;
      default:
        return;
    }
    if (nextIndex === currentIndex) return;
    const nextTab = TAB_ORDER[nextIndex];
    if (!nextTab) return;
    e.preventDefault();
    if (switchTab(nextTab)) tabRefs.current[nextTab]?.focus();
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-sm font-medium text-slate-700">フォーム設計</span>
        <div
          role="tablist"
          aria-label="フォーム設計の編集モード"
          className="flex bg-slate-100 rounded-md p-0.5"
        >
          {TAB_ORDER.map((id) => (
            <button
              key={id}
              ref={(el) => {
                tabRefs.current[id] = el;
              }}
              role="tab"
              aria-selected={tab === id}
              aria-controls={`panel-${id}`}
              aria-disabled={id === 'json' ? hasDuplicateStep : undefined}
              id={`tab-${id}`}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => switchTab(id)}
              onKeyDown={handleTabKeyDown}
              className={`px-3 py-1 text-xs rounded focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-1 transition-colors ${
                tab === id
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600'
              }`}
            >
              {TAB_LABELS[id]}
            </button>
          ))}
        </div>
      </div>

      <div
        role="tabpanel"
        id="panel-visual"
        aria-labelledby="tab-visual"
        hidden={tab !== 'visual'}
      >
        <FormSchemaBuilder
          key={builderKey}
          schema={
            schemaObj as {
              startStep: string;
              steps: Record<string, unknown>;
            }
          }
          onChange={handleBuilderChange}
        />
        {hasDuplicateStep && (
          <div className="text-xs text-red-600 mt-2">
            ステップの重複を直すと、保存と JSON タブへの切り替えができます
          </div>
        )}
      </div>
      <div
        role="tabpanel"
        id="panel-json"
        aria-labelledby="tab-json"
        hidden={tab !== 'json'}
      >
        <textarea
          aria-label="JSON schema editor"
          aria-invalid={Boolean(jsonError)}
          aria-describedby={jsonError ? jsonErrorId : undefined}
          value={schemaJson}
          onChange={(e) => handleJsonChange(e.target.value)}
          rows={20}
          spellCheck={false}
          className={`w-full px-3 py-2 border rounded-md text-xs font-mono bg-slate-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 ${
            jsonError ? 'border-red-400' : 'border-slate-300'
          }`}
        />
        {/* 中身と一緒に挿入すると読み上げられないことがあるため、要素は常に置く */}
        <div
          id={jsonErrorId}
          role="alert"
          className={jsonError ? 'text-xs text-red-600 mt-1' : ''}
        >
          {jsonError}
        </div>
      </div>
    </div>
  );
}
