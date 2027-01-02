import { useEffect, useState, memo, useMemo } from 'react';
import { MessageSquare, RefreshCw } from 'lucide-react';
import { formatDate } from '../lib/format-date';
import { api, type InboundMessageListItem } from '../lib/api';
import LoadingButton from '../components/LoadingButton';
import EmptyState from '../components/EmptyState';
import ErrorAlert from '../components/ErrorAlert';
import UnsentNotice from '../components/UnsentNotice';

export default function Messages() {
  const [items, setItems] = useState<InboundMessageListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    try {
      setItems(await api.listMessages());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, []);

  // ⚡ Bolt: items.map を useMemo でラップし、error などの他 state が
  // 変わった際の不要な O(N) 再計算と React 要素生成を防ぎます。
  const messageRows = useMemo(() => {
    return items.map((m) => <MessageRow key={m.id} message={m} />);
  }, [items]);

  return (
    <div>
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">受信メッセージ</h1>
          <p className="text-sm text-slate-500 mt-1">
            LINEから受信した最新100件を表示します
          </p>
        </div>
        <LoadingButton onClick={refresh} loading={loading} icon={RefreshCw}>
          更新
        </LoadingButton>
      </div>

      <ErrorAlert error={error} />

      <div className="mt-6 bg-white border border-slate-200 rounded-lg overflow-hidden">
        {loading ? (
          <div className="p-5 text-sm text-slate-500">読み込み中…</div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={MessageSquare}
            title="まだメッセージを受信していません"
            description="ユーザーがLINEで送信したメッセージやイベントがここに表示されます。"
          />
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="text-left px-4 py-2 font-medium">受信時刻</th>
                <th className="text-left px-4 py-2 font-medium">イベント</th>
                <th className="text-left px-4 py-2 font-medium">
                  メッセージ種別
                </th>
                <th className="text-left px-4 py-2 font-medium">テキスト</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">{messageRows}</tbody>
          </table>
        )}
      </div>
    </div>
  );
}

/**
 * ⚡ Bolt: 不要な再レンダーを防ぐために React.memo() でラップしています。
 * 行がマウントされたままの状態で、message の参照が変わらない場合に
 * 再レンダーをスキップし、描画時間を短縮します（loading の変化で行自体が
 * アンマウント／再マウントされる場合は対象外です）。
 */
const MessageRow = memo(function MessageRow({
  message: m,
}: {
  message: InboundMessageListItem;
}) {
  return (
    <tr>
      <td className="px-4 py-2 text-slate-700 whitespace-nowrap">
        {formatDate(m.receivedAt)}
      </td>
      <td className="px-4 py-2">
        <span className="px-2 py-0.5 text-xs rounded bg-slate-100 text-slate-700">
          {m.eventType}
        </span>
      </td>
      <td className="px-4 py-2 text-slate-700">{m.messageType ?? '—'}</td>
      <td className="px-4 py-2 text-slate-900">
        {m.unsentAt ? (
          <UnsentNotice />
        ) : (
          (m.text ?? <span className="text-slate-400">(テキストなし)</span>)
        )}
      </td>
    </tr>
  );
});
