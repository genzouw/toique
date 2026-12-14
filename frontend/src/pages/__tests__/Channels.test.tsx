import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Channels from '../Channels';
import { api, type LineChannel } from '../../lib/api';
import { buildWebhookUrl } from '../../lib/webhook-url';

vi.mock('../../lib/api', () => ({
  api: {
    listChannels: vi.fn(),
    createChannel: vi.fn(),
    deleteChannel: vi.fn(),
    updateChannelCredentials: vi.fn(),
  },
}));

describe('Channels Page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('displays error message when listChannels API fails on refresh', async () => {
    const errorMessage = 'Failed to fetch channels';
    vi.mocked(api.listChannels).mockRejectedValue(new Error(errorMessage));

    render(<Channels />);

    await waitFor(() => {
      expect(screen.getByText(errorMessage)).toBeInTheDocument();
    });

    expect(screen.queryByText('読み込み中…')).not.toBeInTheDocument();
  });

  it('loads and displays channels successfully', async () => {
    const mockChannel: LineChannel = {
      id: '1',
      tenantId: 'tenant-1',
      channelId: 'channel-1',
      displayName: 'Test Channel 1',
      isActive: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    };
    vi.mocked(api.listChannels).mockResolvedValue([mockChannel]);

    render(<Channels />);

    await waitFor(() => {
      expect(screen.getByText('Test Channel 1')).toBeInTheDocument();
    });

    expect(screen.queryByText('読み込み中…')).not.toBeInTheDocument();
    expect(screen.getByText('Channel ID: channel-1')).toBeInTheDocument();
  });

  it('renders the actual webhook URL with the registered channel ID', async () => {
    const mockChannel: LineChannel = {
      id: 'item-1',
      tenantId: 'tenant-1',
      channelId: '2001234567',
      displayName: 'Channel A',
      isActive: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    };
    vi.mocked(api.listChannels).mockResolvedValue([mockChannel]);

    render(<Channels />);

    const expectedUrl = `${window.location.origin}/webhooks/line/2001234567`;
    await waitFor(() => {
      expect(screen.getByText(expectedUrl)).toBeInTheDocument();
    });

    expect(
      screen.queryByText('/webhooks/line/<Channel ID>'),
    ).not.toBeInTheDocument();
  });

  async function openCredentialsForm() {
    const mockChannel: LineChannel = {
      id: 'item-1',
      tenantId: 'tenant-1',
      channelId: '2001234567',
      displayName: 'Channel A',
      isActive: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    };
    vi.mocked(api.listChannels).mockResolvedValue([mockChannel]);
    render(<Channels />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Channel A の認証情報を更新',
      }),
    );
  }

  it('入力した認証情報だけを前後の空白を除いて送り、フォームを閉じる', async () => {
    vi.mocked(api.updateChannelCredentials).mockResolvedValue(
      {} as LineChannel,
    );
    await openCredentialsForm();
    const submit = screen.getByRole('button', { name: '更新する' });
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByLabelText('新しい Channel Access Token'), {
      target: { value: '  new-token  ' },
    });
    fireEvent.click(submit);

    expect(
      await screen.findByText('認証情報を更新しました'),
    ).toBeInTheDocument();
    expect(api.updateChannelCredentials).toHaveBeenCalledWith('item-1', {
      channelSecret: undefined,
      channelAccessToken: 'new-token',
    });
    expect(
      screen.queryByRole('button', { name: '更新する' }),
    ).not.toBeInTheDocument();
  });

  it('更新に失敗したらエラーを表示し、入力を残す', async () => {
    vi.mocked(api.updateChannelCredentials).mockRejectedValue(
      new Error('update failed'),
    );
    await openCredentialsForm();
    const secret = screen.getByLabelText('新しい Channel Secret');

    fireEvent.change(secret, { target: { value: 'new-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '更新する' }));

    expect(await screen.findByText('update failed')).toBeInTheDocument();
    expect(secret).toHaveValue('new-secret');
    expect(
      screen.queryByText('認証情報を更新しました'),
    ).not.toBeInTheDocument();
  });

  it('送信中は開閉ボタンを無効にし、失敗したら開閉を戻して入力を残す', async () => {
    let reject: (err: Error) => void = () => {};
    vi.mocked(api.updateChannelCredentials).mockReturnValue(
      new Promise<LineChannel>((_, r) => {
        reject = r;
      }),
    );
    await openCredentialsForm();
    const toggle = screen.getByRole('button', {
      name: 'Channel A の認証情報を更新',
    });
    const secret = screen.getByLabelText('新しい Channel Secret');

    fireEvent.change(secret, { target: { value: 'new-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '更新する' }));

    await waitFor(() => expect(toggle).toBeDisabled());
    fireEvent.click(toggle);
    expect(secret).toBeInTheDocument();

    reject(new Error('update failed'));

    expect(await screen.findByText('update failed')).toBeInTheDocument();
    expect(toggle).toBeEnabled();
    expect(secret).toHaveValue('new-secret');
  });

  it('copies the webhook URL to clipboard and shows feedback', async () => {
    const mockChannel: LineChannel = {
      id: 'item-1',
      tenantId: 'tenant-1',
      channelId: '2001234567',
      displayName: 'Channel A',
      isActive: true,
      createdAt: '2024-01-01T00:00:00.000Z',
    };
    vi.mocked(api.listChannels).mockResolvedValue([mockChannel]);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(<Channels />);

    const copyButton = await screen.findByRole('button', {
      name: /Webhook URL をコピー/,
    });

    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/webhooks/line/2001234567`,
      );
    });
    await waitFor(() => {
      expect(screen.getByText('コピー済み')).toBeInTheDocument();
    });
  });
});

describe('buildWebhookUrl', () => {
  it('prepends the current origin to the webhook path', () => {
    expect(buildWebhookUrl('2001234567')).toBe(
      `${window.location.origin}/webhooks/line/2001234567`,
    );
  });
});
