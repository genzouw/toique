-- 送信の取り消しが line_unsent_messages に記録されたのに残っている、メッセージの本文とフォームの回答を消し直す。
-- Webhook の処理で記録の後の消去だけが失敗すると、そのイベントはやり直されないため、backup.sh がダンプの前に実行する。
-- 消す条件と消した後の形は backend/src/lib/line/event-handler.ts の eraseUnsentMessage・eraseUnsentAnswers と揃える。

-- ロック待ちなどで止まったまま、後に続くバックアップの時間を使い切らないようにする。
-- backup.sh は 1 文ずつコミットするため、トランザクションの中でしか効かない SET LOCAL は使わない
SET statement_timeout = '60s';

-- メッセージの本文。unsent_at がある行は消去済みなので対象にしない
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

-- フォームの回答。消去済みの項目は answer_message_ids に残っていないので対象にならない。
-- line_sessions を submissions より先に消す理由は eraseUnsentAnswers のコメントを参照。
-- 最後の @> は、対象を集めた後に始め直されたセッションの新しい回答を消さないための再確認
UPDATE line_sessions AS s
SET
  answers = s.answers || e.erased,
  answer_message_ids = s.answer_message_ids - e.fields
FROM (
  SELECT
    t.id,
    jsonb_object_agg(m.field, NULL::text) AS erased,
    array_agg(m.field) AS fields,
    jsonb_object_agg(m.field, m.message_id) AS message_ids
  FROM line_sessions AS t
  CROSS JOIN LATERAL jsonb_each_text(t.answer_message_ids) AS m (field, message_id)
  INNER JOIN line_users AS lu ON t.line_user_id = lu.id
  INNER JOIN line_unsent_messages AS u
    ON lu.line_channel_id = u.line_channel_id AND m.message_id = u.message_id
  GROUP BY t.id
) AS e
WHERE
  s.id = e.id
  AND s.answer_message_ids @> e.message_ids;

UPDATE submissions AS s
SET
  answers = s.answers || e.erased,
  answer_message_ids = s.answer_message_ids - e.fields
FROM (
  SELECT
    t.id,
    jsonb_object_agg(m.field, NULL::text) AS erased,
    array_agg(m.field) AS fields,
    jsonb_object_agg(m.field, m.message_id) AS message_ids
  FROM submissions AS t
  CROSS JOIN LATERAL jsonb_each_text(t.answer_message_ids) AS m (field, message_id)
  INNER JOIN line_users AS lu ON t.line_user_id = lu.id
  INNER JOIN line_unsent_messages AS u
    ON lu.line_channel_id = u.line_channel_id AND m.message_id = u.message_id
  GROUP BY t.id
) AS e
WHERE
  s.id = e.id
  AND s.answer_message_ids @> e.message_ids;
