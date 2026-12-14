import { Resend } from 'resend';
import {
  MAIL_SEND_TIMEOUT_MS,
  type MailAdapter,
  type MailMessage,
} from './types.js';

export interface ResendAdapterOptions {
  apiKey: string;
  defaultFrom: string;
}

export class ResendAdapter implements MailAdapter {
  readonly name = 'resend' as const;
  private client: Resend;
  private defaultFrom: string;

  constructor(options: ResendAdapterOptions) {
    this.client = new Resend(options.apiKey);
    this.defaultFrom = options.defaultFrom;
  }

  async send(message: MailMessage): Promise<void> {
    const from = message.from ?? this.defaultFrom;
    const signal = AbortSignal.timeout(MAIL_SEND_TIMEOUT_MS);
    const { error } = await this.client.emails.send(
      {
        from,
        to: message.to,
        replyTo: message.replyTo,
        subject: message.subject,
        text: message.text,
        html: message.html,
      },
      { signal },
    );
    // Resend SDK は HTTP エラーでも例外を投げず { data: null, error } を返すため、ここで例外にする
    if (error) {
      // 時間切れは Resend に届いたかが分からないため、再試行せず、送信の拒否と区別できる例外にする
      if (signal.aborted) {
        throw new Error('Resend send timed out: delivery status unknown');
      }
      throw new Error(`Resend send failed: ${error.name}: ${error.message}`);
    }
  }
}
