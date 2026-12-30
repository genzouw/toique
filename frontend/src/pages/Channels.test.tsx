import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import Channels from './Channels';
import { api, ApiError, type LineChannel } from '../lib/api';

// ApiError は本物を使い、画面が instanceof で判定できるようにする
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  api: {
    listChannels: vi.fn(),
    createChannel: vi.fn(),
    deleteChannel: vi.fn(),
  },
}));

const DELETE_CONFIRM_MESSAGE =
  'チャネル「Test Channel 1」を削除しますか？\nこのチャネルのフォーム・回答・受信メッセージ・LINE ユーザーの情報もまとめて削除され、元に戻せません。';

describe('Channels Page', () => {
  const mockChannels: LineChannel[] = [
    {
      id: 'ch-1',
      channelId: '1234567890',
      displayName: 'Test Channel 1',
      tenantId: 'tenant-1',
      isActive: true,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'ch-2',
      channelId: '0987654321',
      displayName: 'Test Channel 2',
      tenantId: 'tenant-1',
      isActive: true,
      createdAt: new Date().toISOString(),
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'confirm').mockImplementation(() => true);
    vi.mocked(api.listChannels).mockResolvedValue(mockChannels);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('empty state', () => {
    it('renders the empty state when no channels are registered', async () => {
      vi.mocked(api.listChannels).mockResolvedValue([]);

      render(<Channels />);

      expect(
        await screen.findByText('まだ登録されていません'),
      ).toBeInTheDocument();

      expect(
        screen.getByText(
          '上のフォームから新しいLINEチャネルを登録してください。',
        ),
      ).toBeInTheDocument();
    });
  });

  describe('copy webhook url', () => {
    // ブラウザの翻訳機能と同じく、ボタンの文言のテキストノードを <font> に置き換える
    const translate = (element: HTMLElement) => {
      const text = document
        .createTreeWalker(element, NodeFilter.SHOW_TEXT)
        .nextNode()!;
      const font = document.createElement('font');
      font.textContent = 'translated';
      text.parentNode!.replaceChild(font, text);
    };

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('翻訳機能が文言を <font> に置き換えた後でも、コピー済みの表示へ切り替わって戻る', async () => {
      vi.stubGlobal('navigator', {
        clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      render(<Channels />);
      const button = await screen.findByRole('button', {
        name: /^Test Channel 1 の Webhook URL をコピー/,
      });
      vi.useFakeTimers();

      translate(button);
      await act(async () => {
        fireEvent.click(button);
      });
      expect(button).toHaveAccessibleName(
        'Test Channel 1 の Webhook URL をコピー済み',
      );

      translate(button);
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(button).toHaveAccessibleName(
        /^Test Channel 1 の Webhook URL をコピー: /,
      );
    });
  });

  describe('delete flow', () => {
    it('deletes a channel when the user confirms', async () => {
      vi.mocked(api.deleteChannel).mockResolvedValue(undefined);

      render(<Channels />);

      // Wait for the channels to be loaded
      await waitFor(() => {
        expect(screen.getByText('Test Channel 1')).toBeInTheDocument();
      });

      const deleteButtons = screen.getAllByRole('button', {
        name: 'Test Channel 1 を削除',
      });
      fireEvent.click(deleteButtons[0]!);

      expect(window.confirm).toHaveBeenCalledWith(DELETE_CONFIRM_MESSAGE);

      await waitFor(() => {
        expect(api.deleteChannel).toHaveBeenCalledWith('ch-1');
        // Initial load + refresh after delete
        expect(api.listChannels).toHaveBeenCalledTimes(2);
      });
    });

    it('does not delete a channel when the user cancels', async () => {
      vi.spyOn(window, 'confirm').mockImplementation(() => false);

      render(<Channels />);

      await waitFor(() => {
        expect(screen.getByText('Test Channel 1')).toBeInTheDocument();
      });

      const deleteButtons = screen.getAllByRole('button', {
        name: 'Test Channel 1 を削除',
      });
      fireEvent.click(deleteButtons[0]!);

      expect(window.confirm).toHaveBeenCalledWith(DELETE_CONFIRM_MESSAGE);

      expect(api.deleteChannel).not.toHaveBeenCalled();
      // Only called on initial load
      expect(api.listChannels).toHaveBeenCalledTimes(1);
    });

    it('displays an error message when deletion fails', async () => {
      const errorMessage = 'Deletion failed';
      vi.mocked(api.deleteChannel).mockRejectedValue(new Error(errorMessage));

      render(<Channels />);

      await waitFor(() => {
        expect(screen.getByText('Test Channel 1')).toBeInTheDocument();
      });

      const deleteButtons = screen.getAllByRole('button', {
        name: 'Test Channel 1 を削除',
      });
      fireEvent.click(deleteButtons[0]!);

      await waitFor(() => {
        expect(screen.getByText(errorMessage)).toBeInTheDocument();
      });

      expect(api.deleteChannel).toHaveBeenCalledWith('ch-1');
      // No refresh should happen on failure
      expect(api.listChannels).toHaveBeenCalledTimes(1);
    });
  });
  describe('create flow', () => {
    function fillAndSubmit(overrides: Record<string, string> = {}) {
      const values = {
        channelId: '2001234567',
        channelSecret: 'secret', // pragma: allowlist secret
        channelAccessToken: 'token',
        ...overrides,
      };
      fireEvent.change(screen.getByLabelText(/表示名/), {
        target: { value: 'Brand' },
      });
      fireEvent.change(screen.getByLabelText(/Channel ID/), {
        target: { value: values.channelId },
      });
      fireEvent.change(screen.getByLabelText(/Channel Secret/), {
        target: { value: values.channelSecret },
      });
      fireEvent.change(screen.getByLabelText(/Channel Access Token/), {
        target: { value: values.channelAccessToken },
      });
      fireEvent.click(screen.getByRole('button', { name: 'チャネルを登録' }));
    }

    it('前後の空白を取り除いた値を送る', async () => {
      render(<Channels />);
      await screen.findByText('Test Channel 1');
      fillAndSubmit({
        channelId: ' 2001234567 ',
        channelSecret: '  secret  ', // pragma: allowlist secret
        channelAccessToken: '\u3000token\t',
      });

      await waitFor(() => {
        expect(api.createChannel).toHaveBeenCalledWith({
          channelId: '2001234567',
          channelSecret: 'secret', // pragma: allowlist secret
          channelAccessToken: 'token',
          displayName: 'Brand',
        });
      });
    });

    it.each(['channelId', 'channelSecret', 'channelAccessToken'])(
      '%s が空白だけなら登録せず、理由を表示する',
      async (field) => {
        render(<Channels />);
        await screen.findByText('Test Channel 1');
        fillAndSubmit({ [field]: '   ' });

        expect(screen.getByRole('alert')).toHaveTextContent(
          'Channel ID・Channel Secret・Channel Access Token は空白だけでは登録できません',
        );
        expect(api.createChannel).not.toHaveBeenCalled();
      },
    );

    it('shows the API message when the channel is already registered (409)', async () => {
      vi.mocked(api.createChannel).mockRejectedValue(
        new ApiError(
          409,
          JSON.stringify({
            error: 'この LINE チャネルはすでに登録されています',
          }),
        ),
      );

      render(<Channels />);
      await screen.findByText('Test Channel 1');
      fillAndSubmit();

      expect(await screen.findByRole('alert')).toHaveTextContent(
        /^この LINE チャネルはすでに登録されています$/,
      );
    });

    it('shows the API message when the plan limit is reached (403)', async () => {
      vi.mocked(api.createChannel).mockRejectedValue(
        new ApiError(
          403,
          JSON.stringify({
            error: 'LINEチャネルの登録上限に達しています',
            allowed: false,
          }),
        ),
      );

      render(<Channels />);
      await screen.findByText('Test Channel 1');
      fillAndSubmit();

      expect(await screen.findByRole('alert')).toHaveTextContent(
        /^LINEチャネルの登録上限に達しています$/,
      );
    });

    it('keeps the raw message for other API errors', async () => {
      vi.mocked(api.createChannel).mockRejectedValue(
        new ApiError(500, JSON.stringify({ error: 'Internal Server Error' })),
      );

      render(<Channels />);
      await screen.findByText('Test Channel 1');
      fillAndSubmit();

      expect(
        await screen.findByText(
          'API error: 500 {"error":"Internal Server Error"}',
        ),
      ).toBeInTheDocument();
    });
  });
});
