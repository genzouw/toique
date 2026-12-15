-- 送信の取り消しが line_unsent_messages に記録されたのに、本文が残っている行を消し直す。
-- Webhook の処理で記録の後の消去だけが失敗すると、そのイベントはやり直されないため、backup.sh がダンプの前に実行する。
-- 消す条件と消した後の形は backend/src/lib/line/event-handler.ts の eraseUnsentMessage と揃える。
-- unsent_at がある行は消去済みなので対象にしない。

-- ロック待ちなどで止まったまま、後に続くバックアップの時間を使い切らないようにする
SET LOCAL statement_timeout = '60s';

UPDATE inbound_messages AS i
SET
  text = NULL,
  raw_event = jsonb_set(
    i.raw_event,
    '{message}',
    jsonb_build_object(
      'id', i.raw_event -> 'message' -> 'id',
      'type', i.raw_event -> 'message' -> 'type'
    )
  ),
  unsent_at = u.unsent_at
FROM line_unsent_messages AS u
WHERE
  i.line_channel_id = u.line_channel_id
  AND (i.raw_event -> 'message' ->> 'id') = u.message_id
  AND i.event_type = 'message'
  AND i.unsent_at IS NULL;
