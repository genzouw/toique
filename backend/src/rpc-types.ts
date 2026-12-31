// frontend が import type で参照する、API のレスポンスの型。ルートの定義から導くため、
// backend でレスポンスの形を変えると、その項目を読む frontend のコードが型エラーになる。
// build:rpc-types が .d.ts を生成し、frontend はそれを読む。このファイルには値を書かない。
import type { hc, InferResponseType } from 'hono/client';
import type { AdminContactsRoute } from './routes/admin/contacts.js';
import type { AdminMeRoute } from './routes/admin/me.js';
import type { AdminUsersRoute } from './routes/admin/users.js';
import type { BillingRoute } from './routes/billing.js';
import type { ContactRoute } from './routes/contact.js';
import type { FormsRoute } from './routes/forms.js';
import type { LineChannelsRoute } from './routes/line-channels.js';
import type { MessagesRoute } from './routes/messages.js';
import type { OnboardingRoute } from './routes/onboarding.js';
import type { SubmissionsRoute } from './routes/submissions.js';
import type { UsageRoute } from './routes/usage.js';

type AdminContactsClient = ReturnType<typeof hc<AdminContactsRoute>>;
type AdminMeClient = ReturnType<typeof hc<AdminMeRoute>>;
type AdminUsersClient = ReturnType<typeof hc<AdminUsersRoute>>;
type BillingClient = ReturnType<typeof hc<BillingRoute>>;
type ContactClient = ReturnType<typeof hc<ContactRoute>>;
type FormsClient = ReturnType<typeof hc<FormsRoute>>;
type LineChannelsClient = ReturnType<typeof hc<LineChannelsRoute>>;
type MessagesClient = ReturnType<typeof hc<MessagesRoute>>;
type OnboardingClient = ReturnType<typeof hc<OnboardingRoute>>;
type SubmissionsClient = ReturnType<typeof hc<SubmissionsRoute>>;
type UsageClient = ReturnType<typeof hc<UsageRoute>>;

export type FormListItem = InferResponseType<
  FormsClient['index']['$get'],
  200
>[number];
export type Form = InferResponseType<FormsClient[':id']['$get'], 200>;
export type CreatedForm = InferResponseType<FormsClient['index']['$post'], 201>;
export type UpdatedForm = InferResponseType<FormsClient[':id']['$patch'], 200>;

export type LineChannel = InferResponseType<
  LineChannelsClient['index']['$get'],
  200
>[number];
export type CreatedLineChannel = InferResponseType<
  LineChannelsClient['index']['$post'],
  201
>;
export type UpdatedLineChannel = InferResponseType<
  LineChannelsClient[':id']['$patch'],
  200
>;

export type InboundMessageListItem = InferResponseType<
  MessagesClient['index']['$get'],
  200
>[number];
export type MessageCount = InferResponseType<
  MessagesClient['count']['$get'],
  200
>;

export type Submission = InferResponseType<
  SubmissionsClient['index']['$get'],
  200
>[number];

export type UsageResponse = InferResponseType<
  UsageClient['index']['$get'],
  200
>;

export type OnboardingStatus = InferResponseType<
  OnboardingClient['me']['$get'],
  200
>;
export type CreatedTenant = InferResponseType<
  OnboardingClient['index']['$post'],
  201
>;

export type CheckoutSession = InferResponseType<
  BillingClient['checkout']['$post'],
  200
>;
export type PortalSession = InferResponseType<
  BillingClient['portal']['$post'],
  200
>;

export type ContactSubmitResult = InferResponseType<
  ContactClient['index']['$post'],
  200
>;

export type AdminMe = InferResponseType<AdminMeClient['index']['$get'], 200>;
export type AdminUserListItem = InferResponseType<
  AdminUsersClient['index']['$get'],
  200
>[number];
export type AdminUserDetail = InferResponseType<
  AdminUsersClient[':id']['$get'],
  200
>;
export type ContactListItem = InferResponseType<
  AdminContactsClient['index']['$get'],
  200
>[number];
export type ContactDetail = InferResponseType<
  AdminContactsClient[':id']['$get'],
  200
>;
export type UpdatedContact = InferResponseType<
  AdminContactsClient[':id']['$patch'],
  200
>;
