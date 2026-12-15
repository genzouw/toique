// LINE Messaging API Webhook event types
// 公式仕様: https://developers.line.biz/ja/reference/messaging-api/#webhook-event-objects
// Phase 1 で扱うイベントのみ最小限定義する

export type LineSource = {
  type: 'user' | 'group' | 'room';
  userId?: string;
  groupId?: string;
  roomId?: string;
};

// すべての Webhook イベントに入る。再送されたイベントにも最初と同じ値が入る
type LineEventBase = {
  webhookEventId: string;
};

export type LineMessageContent =
  | { type: 'text'; id: string; text: string }
  | { type: 'image'; id: string; contentProvider: { type: string } }
  | { type: 'video'; id: string; contentProvider: { type: string } }
  | { type: 'audio'; id: string; contentProvider: { type: string } }
  | { type: 'file'; id: string; fileName: string; fileSize: number }
  | {
      type: 'location';
      id: string;
      address?: string;
      latitude: number;
      longitude: number;
    }
  | { type: 'sticker'; id: string; packageId: string; stickerId: string };

export type LineMessageEvent = LineEventBase & {
  type: 'message';
  replyToken: string;
  source: LineSource;
  timestamp: number;
  message: LineMessageContent;
};

export type LineFollowEvent = LineEventBase & {
  type: 'follow';
  replyToken: string;
  source: LineSource;
  timestamp: number;
};

export type LineUnfollowEvent = LineEventBase & {
  type: 'unfollow';
  source: LineSource;
  timestamp: number;
};

export type LinePostbackEvent = LineEventBase & {
  type: 'postback';
  replyToken: string;
  source: LineSource;
  timestamp: number;
  postback: { data: string };
};

// 利用者が送信を取り消したときに届く。replyToken は無い
export type LineUnsendEvent = LineEventBase & {
  type: 'unsend';
  source: LineSource;
  timestamp: number;
  unsend: { messageId: string };
};

export type LineWebhookEvent = (
  | LineMessageEvent
  | LineFollowEvent
  | LineUnfollowEvent
  | LinePostbackEvent
  | LineUnsendEvent
) & {
  webhookEventId?: string;
  deliveryContext?: { isRedelivery: boolean };
};

export type LineWebhookPayload = {
  destination: string;
  events: LineWebhookEvent[];
};
