import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { api, ApiError } from '../api';
import { clearAdminAuth, setAdminAuth } from '../admin-auth';

describe('API client library', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('error handling', () => {
    it('should throw an error with status and text when !res.ok', async () => {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('Bad Request'),
      } as Response);

      await expect(api.listForms()).rejects.toThrow(
        'API error: 400 Bad Request',
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/forms'),
        expect.objectContaining({
          credentials: 'include',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
          }),
        }),
      );
    });
  });

  describe('ApiError', () => {
    it('keeps the status and the error field of a JSON body', async () => {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 409,
        text: () => Promise.resolve('{"error":"重複しています"}'),
      } as Response);

      const err = await api.listForms().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({
        status: 409,
        serverError: '重複しています',
        message: 'API error: 409 {"error":"重複しています"}',
      });
    });

    it('leaves serverError undefined for a text body', async () => {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('Bad Request'),
      } as Response);

      const err = await api.listForms().catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 400, serverError: undefined });
    });
  });

  describe('successful responses', () => {
    it('should return undefined when status is 204', async () => {
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 204,
      } as Response);

      const result = await api.listForms();
      expect(result).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('should return parsed JSON when status is 200', async () => {
      const mockData = [{ id: '1', name: 'Form 1' }];
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(mockData),
      } as Response);

      const result = await api.listForms();
      expect(result).toEqual(mockData);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('運営者 API の Authorization ヘッダー', () => {
    beforeEach(() => {
      clearAdminAuth();
      window.localStorage.clear();
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      } as Response);
    });

    afterEach(() => {
      clearAdminAuth();
      window.localStorage.clear();
    });

    function sentHeaders(): Record<string, string> {
      const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
      return init.headers as Record<string, string>;
    }

    it('メモリに持つ資格情報を Basic 認証として付ける', async () => {
      setAdminAuth('bWVtb3J5');

      await api.getAdminMe();

      expect(sentHeaders()['Authorization']).toBe('Basic bWVtb3J5');
    });

    it('localStorage に残った以前の資格情報は使わない', async () => {
      window.localStorage.setItem('adminAuth', 'bGVnYWN5');

      await api.getAdminMe();

      expect(sentHeaders()).not.toHaveProperty('Authorization');
    });

    it('運営者 API 以外には資格情報を付けない', async () => {
      setAdminAuth('bWVtb3J5');

      await api.listForms();

      expect(sentHeaders()).not.toHaveProperty('Authorization');
    });
  });

  describe('downloadSubmissionsCsv', () => {
    let mockAnchor: {
      href: string;
      download: string;
      click: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
    };
    let createObjectURLSpy: ReturnType<typeof vi.spyOn>;
    let revokeObjectURLSpy: ReturnType<typeof vi.spyOn>;
    let appendChildSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      mockAnchor = {
        href: '',
        download: '',
        click: vi.fn(),
        remove: vi.fn(),
      };
      vi.spyOn(document, 'createElement').mockReturnValue(
        mockAnchor as unknown as HTMLAnchorElement,
      );
      appendChildSpy = vi
        .spyOn(document.body, 'appendChild')
        .mockReturnValue(mockAnchor as unknown as HTMLAnchorElement);
      createObjectURLSpy = vi
        .spyOn(global.URL, 'createObjectURL')
        .mockReturnValue('blob:http://localhost/fake-blob-url');
      revokeObjectURLSpy = vi
        .spyOn(global.URL, 'revokeObjectURL')
        .mockImplementation(() => {});
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should throw an error when fetch response is not ok', async () => {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 403,
      } as Response);

      await expect(
        api.downloadSubmissionsCsv('form-1', 'submissions'),
      ).rejects.toThrow('CSV ダウンロードに失敗しました: 403');
    });

    it('should download CSV via blob and anchor element', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-22T12:00:00Z'));

      const mockBlob = new Blob(['col1,col2\na,b'], { type: 'text/csv' });
      fetchSpy.mockResolvedValue({
        ok: true,
        blob: () => Promise.resolve(mockBlob),
      } as Response);

      await api.downloadSubmissionsCsv('form-123', 'my_form');

      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/submissions/export?formId=form-123'),
        expect.objectContaining({ credentials: 'include' }),
      );
      expect(createObjectURLSpy).toHaveBeenCalledWith(mockBlob);
      expect(document.createElement).toHaveBeenCalledWith('a');
      expect(mockAnchor.href).toBe('blob:http://localhost/fake-blob-url');
      expect(mockAnchor.download).toBe('my_form_20260422.csv');
      expect(appendChildSpy).toHaveBeenCalledWith(mockAnchor);
      expect(mockAnchor.click).toHaveBeenCalled();
      expect(mockAnchor.remove).toHaveBeenCalled();
      expect(revokeObjectURLSpy).toHaveBeenCalledWith(
        'blob:http://localhost/fake-blob-url',
      );
    });

    it('should encode formId in the export URL', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

      const mockBlob = new Blob(['data'], { type: 'text/csv' });
      fetchSpy.mockResolvedValue({
        ok: true,
        blob: () => Promise.resolve(mockBlob),
      } as Response);

      await api.downloadSubmissionsCsv('id with spaces', 'report');

      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          '/api/v1/submissions/export?formId=id%20with%20spaces',
        ),
        expect.objectContaining({ credentials: 'include' }),
      );
      expect(mockAnchor.download).toBe('report_20260101.csv');
    });
  });
});
