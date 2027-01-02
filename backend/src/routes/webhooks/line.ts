import { Hono } from 'hono';
import { z } from 'zod';
import { lineSignature } from '../../middleware/line-signature.js';
import { handleLineEvent } from '../../lib/line/event-handler.js';
import { logger } from '../../lib/logger.js';
import type {
  LineWebhookEvent,
  LineWebhookPayload,
} from '../../lib/line/types.js';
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

// 処理名に使うイベント種別。型に種別を足してここに足し忘れると、型エラーになる
const KNOWN_EVENT_TYPES: Record<LineWebhookEvent['type'], true> = {
  message: true,
  postback: true,
  follow: true,
  unfollow: true,
  unsend: true,
};
const knownEventTypes = new Set<unknown>(Object.keys(KNOWN_EVENT_TYPES));

async function processEvents(
  channel: Channel,
  events: LineWebhookPayload['events'],
): Promise<void> {
  for (const event of events) {
    // 再送は処理しない。handleLineEvent は webhookEventId で重複を弾くが、次の 2 点のため入口でも読み飛ばす。
    // - webhook_event_id を持たない行（列を足す前に保存した行）とは照合できず、その再送は二重に処理される。
    //   LINE は再送の回数と間隔を公開していないため、この影響が続く期間は確かめられない
    // - 再送は発生順と違う順で届くことがある。元の配信が保存の前に失敗し、利用者が打ち直して先へ進んだ後に
    //   再送が届くと、古い入力がその時点のステップの回答になる（キャンセル語・トリガー語・unfollow も状態を壊す）。
    //   打ち直した入力は webhookEventId が別なので、重複の排除では防げない
    // その代わり、元の配信が保存の前に失敗したイベントは、再送されても取り戻せない。この損失は受け入れている (#1291)。
    // ログ [line-webhook] skipped redelivered event のうち type が message / postback / follow / unfollow のもので、
    // webhookEventId が inbound_messages.webhook_event_id に無ければ、そのイベントは失われた可能性がある。
    // ただし、元の配信が処理中の場合と、webhook_event_id を持たない行に保存済みの場合を除く。
    // join など inbound_messages に保存しない種類は対象外。実際に出たら、この分岐を見直す。
    // unsend は例外で、再送も処理する。何度実行しても結果が変わらず、
    // 読み飛ばすと取り消されたメッセージの本文と、そこから保存したフォームの回答が残るため。
    if (
      event.deliveryContext?.isRedelivery === true &&
      event.type !== 'unsend'
    ) {
      logger.warn('[line-webhook] skipped redelivered event', {
        channelId: channel.id,
        webhookEventId: event.webhookEventId,
        type: event.type,
      });
      continue;
    }
    try {
      await handleLineEvent(channel, event);
    } catch (err) {
      // 境界の検証は type の型も値も保証しない。受信した値をそのまま処理名にすると、
      // 送る側がエラーのグループを増やせる。文字列以外は変換で例外になり、後続を処理できないこともある
      const type = knownEventTypes.has(event.type) ? event.type : 'unknown';
      logger.error('[line-webhook] event handling failed', {
        operation: `line-webhook/${type}`,
        err,
      });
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
