import { Hono } from 'hono';
import { z } from 'zod';
import { lineSignature } from '../../middleware/line-signature.js';
import { handleLineEvent } from '../../lib/line/event-handler.js';
import { logger } from '../../lib/logger.js';
import type { LineWebhookPayload } from '../../lib/line/types.js';
import type { lineChannels } from '../../schema.js';

type Channel = typeof lineChannels.$inferSelect;

// LINE Webhook ペイロードの境界検証スキーマ。
// イベント本体の詳細は handleLineEvent 側で type ごとに扱うため、
// ここでは「events が配列で各要素がオブジェクト」だけを最低限保証する。
const lineWebhookEventSchema = z.object({}).passthrough();
const lineWebhookPayloadSchema = z.object({
  destination: z.string(),
  events: z.array(lineWebhookEventSchema),
});

async function processEvents(
  channel: Channel,
  events: LineWebhookPayload['events'],
): Promise<void> {
  for (const event of events) {
    // 再送は処理しない。handleLineEvent は webhookEventId で重複を弾くが、次の 2 点のため入口でも読み飛ばす。
    // - webhook_event_id を持たない行（列を足す前に保存した行）とは照合できず、その再送は二重に処理される
    // - 保存されなかった回答が後から届くと、再送を受けた時点のステップへの回答として扱われる
    // その代わり、元の配信が保存の前に失敗したイベントは、再送されても取り戻せない。
    // この分岐を外すかどうかは #1291 で判断する。
    // unsend は例外で、再送も処理する。何度実行しても結果が変わらず、
    // 読み飛ばすと取り消されたメッセージの本文が残るため。
    if (
      event.deliveryContext?.isRedelivery === true &&
      event.type !== 'unsend'
    ) {
      // このイベントの記録はこのログだけなので、1 行で出す。オブジェクトのまま渡すと複数行になり、
      // Cloud Logging でメッセージ名と webhookEventId が別のエントリに分かれる。
      logger.warn(
        '[line-webhook] skipped redelivered event',
        JSON.stringify({
          channelId: channel.id,
          webhookEventId: event.webhookEventId,
          type: event.type,
        }),
      );
      continue;
    }
    try {
      await handleLineEvent(channel, event);
    } catch (err) {
      logger.error('[line-webhook] event handling failed', err);
    }
  }
}

const app = new Hono();

app.post('/:channelId', lineSignature, async (c) => {
  const rawBody = c.get('rawBody' as never) as string;
  const channel = c.get('lineChannel' as never) as Channel;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return c.text('Invalid JSON', 400);
  }

  const result = lineWebhookPayloadSchema.safeParse(parsed);
  if (!result.success) {
    logger.error('[line-webhook] invalid payload', {
      issues: result.error.issues,
    });
    return c.text('Invalid payload', 400);
  }
  const payload = result.data as LineWebhookPayload;

  // Cloud Run のリクエストベースの課金では、CPU はリクエストの処理中にしか割り当てられない。
  // 応答の後に回した DB への保存と LINE への返信は止まるか失われるため、応答の前に処理を終える。
  // イベントごとの失敗は processEvents 内で捕捉してログに残し、200 を返す。
  // LINE は 2 秒以内の応答を求める。超えると 200 を返しても失敗扱いになり、
  // 再送を有効にしたチャネルには同じイベントが再び届きうる。再送分は unsend を除き processEvents で読み飛ばす。
  await processEvents(channel, payload.events);

  return c.json({ ok: true });
});

export default app;
