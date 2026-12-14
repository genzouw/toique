export interface MailMessage {
  from?: string;
  to: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
}

// 送信を待ってから応答する API があるため、送信先が応答しないときは打ち切る。
// アダプター側で適用するので、問い合わせの通知と認証メールの両方に効く。
export const MAIL_SEND_TIMEOUT_MS = 5_000;

export interface MailAdapter {
  readonly name: 'resend' | 'smtp';
  send(message: MailMessage): Promise<void>;
}
