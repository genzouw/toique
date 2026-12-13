export interface MailMessage {
  from?: string;
  to: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
}

// 問い合わせの API は通知メールの送信を待ってから応答するため、送信先が応答しないときは打ち切る。
export const MAIL_SEND_TIMEOUT_MS = 5_000;

export interface MailAdapter {
  readonly name: 'resend' | 'smtp';
  send(message: MailMessage): Promise<void>;
}
