import { API_BASE_URL } from './api-base-url';
import { getAdminAuth } from './admin-auth';
// typecheck が backend のルート定義から生成する型。型だけを読むので、build とテストには要らない。
import type {
  AdminMe,
  AdminUserDetail,
  AdminUserListItem,
  CheckoutSession,
  ContactDetail,
  ContactListItem,
  ContactSubmitResult,
  CreatedForm,
  CreatedLineChannel,
  CreatedTenant,
  Form,
  FormListItem,
  InboundMessageListItem,
  LineChannel,
  MessageCount,
  OnboardingStatus,
  PortalSession,
  Submission,
  UpdatedContact,
  UpdatedForm,
  UpdatedLineChannel,
  UsageResponse,
} from '../../../backend/rpc-types/rpc-types.js';

/**
 * API が 2xx 以外を返したときの例外。message は従来どおり `API error: <status> <本文>` とし、
 * 呼び出し側がステータスで分岐できるよう status を持たせる。
 * serverError は、本文が `{ "error": "..." }` の JSON のときの error の値（利用者に見せる文言）。
 */
export class ApiError extends Error {
  readonly status: number;
  readonly serverError: string | undefined;

  constructor(status: number, body: string) {
    super(`API error: ${status} ${body}`);
    this.name = 'ApiError';
    this.status = status;
    this.serverError = parseServerError(body);
  }
}

function parseServerError(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'error' in parsed &&
      typeof parsed.error === 'string'
    ) {
      return parsed.error;
    }
  } catch {
    // text の応答（400 の検証エラーなど）は JSON ではない
  }
  return undefined;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string>) ?? {}),
  };

  if (path.startsWith('/api/v1/admin/')) {
    const adminAuth = getAdminAuth();
    if (adminAuth) {
      headers['Authorization'] = `Basic ${adminAuth}`;
    }
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    credentials: 'include',
    headers,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new ApiError(res.status, text);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export type {
  AdminUserDetail,
  AdminUserListItem,
  ContactDetail,
  ContactListItem,
  Form,
  FormListItem,
  InboundMessageListItem,
  LineChannel,
  OnboardingStatus,
  Submission,
  UsageResponse,
};

export type ContactCategory =
  'bug' | 'feature' | 'pricing' | 'consultation' | 'other';

export type ContactStatus = 'new' | 'in_review' | 'done';

export type ContactSubmitInput = {
  name: string;
  email: string;
  category: ContactCategory;
  subject: string;
  body: string;
  url?: string;
  /** ハニーポット: 常に空文字で送る */
  website?: string;
};

export type ResourceUsage = UsageResponse['usage']['forms'];

let usagePromise: Promise<UsageResponse> | null = null;

export const api = {
  getOnboardingStatus: () => request<OnboardingStatus>('/api/v1/onboarding/me'),
  createTenant: (tenantName: string) =>
    request<CreatedTenant>('/api/v1/onboarding', {
      method: 'POST',
      body: JSON.stringify({ tenantName }),
    }),
  listChannels: () => request<LineChannel[]>('/api/v1/line-channels'),
  createChannel: (input: {
    channelId: string;
    channelSecret: string;
    channelAccessToken: string;
    displayName: string;
  }) =>
    request<CreatedLineChannel>('/api/v1/line-channels', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateChannelCredentials: (
    id: string,
    input: { channelSecret?: string; channelAccessToken?: string },
  ) =>
    request<UpdatedLineChannel>(`/api/v1/line-channels/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  deleteChannel: (id: string) =>
    request<void>(`/api/v1/line-channels/${id}`, { method: 'DELETE' }),
  listMessages: () => request<InboundMessageListItem[]>('/api/v1/messages'),
  countMessages: () => request<MessageCount>('/api/v1/messages/count'),
  listForms: () => request<FormListItem[]>('/api/v1/forms'),
  getForm: (id: string) => request<Form>(`/api/v1/forms/${id}`),
  createForm: (input: {
    name: string;
    lineChannelId: string;
    status?: string;
    triggerKeyword?: string | null;
    schema: Record<string, unknown>;
  }) =>
    request<CreatedForm>('/api/v1/forms', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateForm: (
    id: string,
    input: Partial<{
      name: string;
      status: string;
      triggerKeyword: string | null;
      schema: Record<string, unknown>;
      version: number;
    }>,
  ) =>
    request<UpdatedForm>(`/api/v1/forms/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  deleteForm: (id: string) =>
    request<void>(`/api/v1/forms/${id}`, { method: 'DELETE' }),
  listSubmissions: () => request<Submission[]>('/api/v1/submissions'),
  getUsage: () => {
    if (!usagePromise) {
      usagePromise = request<UsageResponse>('/api/v1/usage');
      // Clear the cached promise shortly after it resolves/rejects
      // so subsequent intentional refreshes actually hit the API.
      // 500ms is enough to deduplicate simultaneous mount calls.
      usagePromise
        .finally(() => {
          setTimeout(() => {
            usagePromise = null;
          }, 500);
        })
        .catch(() => {}); // Suppress unhandled rejection on this background side-effect chain
    }
    return usagePromise;
  },
  createCheckout: () =>
    request<CheckoutSession>('/api/v1/billing/checkout', { method: 'POST' }),
  createPortalSession: () =>
    request<PortalSession>('/api/v1/billing/portal', { method: 'POST' }),
  exportSubmissionsUrl: (formId: string) =>
    `${API_BASE_URL}/api/v1/submissions/export?formId=${encodeURIComponent(formId)}`,
  submitContact: (input: ContactSubmitInput) =>
    request<ContactSubmitResult>('/api/v1/contact', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getAdminMe: () => request<AdminMe>('/api/v1/admin/me'),
  listAdminUsers: () => request<AdminUserListItem[]>('/api/v1/admin/users'),
  getAdminUser: (id: string) =>
    request<AdminUserDetail>(`/api/v1/admin/users/${id}`),
  listAdminContacts: () => request<ContactListItem[]>('/api/v1/admin/contacts'),
  getAdminContact: (id: string) =>
    request<ContactDetail>(`/api/v1/admin/contacts/${id}`),
  updateAdminContactStatus: (id: string, status: ContactStatus) =>
    request<UpdatedContact>(`/api/v1/admin/contacts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
  async downloadSubmissionsCsv(formId: string, suggestedName: string) {
    const res = await fetch(this.exportSubmissionsUrl(formId), {
      credentials: 'include',
    });
    if (!res.ok) {
      throw new Error(`CSV ダウンロードに失敗しました: ${res.status}`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    a.download = `${suggestedName}_${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
