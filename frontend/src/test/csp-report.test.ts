import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequestPost } from '../../functions/api/csp-report';

async function postAndReadLog(contentType: string, body: string) {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const request = new Request('https://example.com/api/csp-report', {
    method: 'POST',
    headers: {
      'content-type': contentType,
      referer: 'https://example.com/verify-email?token=secret-referer',
    },
    body,
  });
  const response = await onRequestPost({ request, env: {} });
  expect(response.status).toBe(204);
  return String(info.mock.calls[0]?.[0]);
}

describe('CSP レポート受信口のログ', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      'report-uri 形式',
      'application/csp-report',
      JSON.stringify({
        'csp-report': {
          'document-uri':
            'https://example.com/reset-password?token=secret-body&lang=ja',
        },
      }),
    ],
    [
      'report-to 形式',
      'application/reports+json',
      JSON.stringify([
        {
          body: {
            documentURL:
              'https://example.com/reset-password?lang=ja&token=secret-body',
          },
        },
      ]),
    ],
    [
      'JSON でない本文',
      'application/json',
      'https://example.com/reset-password?token=secret-body&lang=ja "x"',
    ],
  ])('%s のトークンを伏せる', async (_name, contentType, body) => {
    const log = await postAndReadLog(contentType, body);

    expect(log).not.toContain('secret-body');
    expect(log).not.toContain('secret-referer');
    expect(log).toContain('token=[redacted]');
    expect(log).toContain('lang=ja');
    expect(() => JSON.parse(log)).not.toThrow();
  });
});
