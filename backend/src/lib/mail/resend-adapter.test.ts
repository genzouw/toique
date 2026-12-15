import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ResendAdapter } from './resend-adapter.js';

const sendMock = vi
  .fn()
  .mockResolvedValue({ data: { id: 'mock-email-id' }, error: null });

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

describe('ResendAdapter', () => {
  beforeEach(() => {
    sendMock.mockClear();
    sendMock.mockResolvedValue({ data: { id: 'mock-email-id' }, error: null });
  });

  it('uses defaultFrom when message.from is omitted', async () => {
    const adapter = new ResendAdapter({
      apiKey: 'test',
      defaultFrom: 'noreply@toique.dev',
    });

    await adapter.send({
      to: ['user@example.com'],
      subject: 'hello',
      text: 'body',
    });

    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'noreply@toique.dev',
        to: ['user@example.com'],
        subject: 'hello',
        text: 'body',
      }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it('prefers message.from over defaultFrom', async () => {
    const adapter = new ResendAdapter({
      apiKey: 'test',
      defaultFrom: 'noreply@toique.dev',
    });

    await adapter.send({
      from: 'override@toique.dev',
      to: ['user@example.com'],
      subject: 'hello',
      text: 'body',
    });

    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'override@toique.dev' }),
      expect.anything(),
    );
  });

  it('rejects when emails.send returns an error', async () => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: 'validation_error', message: 'invalid from address' },
    });
    const adapter = new ResendAdapter({
      apiKey: 'test',
      defaultFrom: 'noreply@toique.dev',
    });

    await expect(
      adapter.send({
        to: ['user@example.com'],
        subject: 'hello',
        text: 'body',
      }),
    ).rejects.toThrow(/validation_error.*invalid from address/);
  });
});
