import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Messages from './Messages';
import { api, type InboundMessageListItem } from '../lib/api';

vi.mock('../lib/api', () => ({
  api: {
    listMessages: vi.fn(),
  },
}));

function makeMessage(
  overrides: Partial<InboundMessageListItem>,
): InboundMessageListItem {
  return {
    id: 'msg-1',
    lineChannelId: 'ch-1',
    lineUserId: null,
    eventType: 'message',
    messageType: 'text',
    text: null,
    receivedAt: '2026-04-15T10:00:00Z',
    unsentAt: null,
    ...overrides,
  };
}

describe('Messages - 送信が取り消されたメッセージ', () => {
  beforeEach(() => {
    vi.mocked(api.listMessages).mockReset();
  });

  it('unsentAt がある行は本文の代わりに「送信が取り消されました」を表示する', async () => {
    vi.mocked(api.listMessages).mockResolvedValue([
      makeMessage({
        id: 'unsent',
        messageType: 'image',
        unsentAt: '2026-04-15T10:05:00Z',
      }),
      makeMessage({ id: 'kept', text: '残る本文' }),
    ]);

    render(<Messages />);

    expect(await screen.findByText('送信が取り消されました')).toBeVisible();
    expect(screen.getByText('残る本文')).toBeVisible();
    expect(screen.queryByText('(テキストなし)')).not.toBeInTheDocument();
  });
});
