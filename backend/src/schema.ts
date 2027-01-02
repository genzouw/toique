import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  unique,
  index,
  uniqueIndex,
  primaryKey,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { PlanId } from './lib/plan-config.js';

const PLAN_IDS = ['free', 'pro'] as const satisfies readonly PlanId[];
const MEMBER_ROLES = ['admin', 'operator', 'viewer'] as const;
export const FORM_STATUSES = ['draft', 'published', 'archived'] as const;
const LINE_SESSION_STATUSES = [
  'in_progress',
  'completed',
  'abandoned',
] as const;
const SUBMISSION_STATUSES = ['new', 'in_review', 'done'] as const;
export const CONTACT_CATEGORIES = [
  'bug',
  'feature',
  'pricing',
  'consultation',
  'other',
] as const;
export const CONTACT_STATUSES = ['new', 'in_review', 'done'] as const;

// -----------------------------
// Better Auth core tables
// -----------------------------
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  token: text('token').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
});

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at', {
    withTimezone: true,
  }),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at', {
    withTimezone: true,
  }),
  scope: text('scope'),
  password: text('password'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const verifications = pgTable('verifications', {
  id: uuid('id').primaryKey().defaultRandom(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// -----------------------------
// Tenancy
// -----------------------------
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  plan: text('plan', { enum: PLAN_IDS }).notNull().default('free'),
  stripeCustomerId: text('stripe_customer_id'),
  stripeSubscriptionId: text('stripe_subscription_id'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Phase 2a では 1ユーザー = 1テナント (user_id に UNIQUE)
export const tenantMembers = pgTable(
  'tenant_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: MEMBER_ROLES }).notNull().default('admin'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('tenant_members_user_id_key').on(t.userId),
    // tenant_id によるフィルタリングとクォータチェックの高速化
    index('tenant_members_tenant_id_idx').on(t.tenantId),
  ],
);

// -----------------------------
// LINE domain (tenant-scoped)
// -----------------------------
export const lineChannels = pgTable(
  'line_channels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    channelId: text('channel_id').notNull().unique(),
    channelSecret: text('channel_secret').notNull(),
    channelAccessToken: text('channel_access_token').notNull(),
    displayName: text('display_name').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // tenant_id によるフィルタリングの高速化
    index('line_channels_tenant_id_idx').on(t.tenantId),
  ],
);

export const lineUsers = pgTable(
  'line_users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    lineChannelId: uuid('line_channel_id')
      .notNull()
      .references(() => lineChannels.id, { onDelete: 'cascade' }),
    lineUserId: text('line_user_id').notNull(),
    displayName: text('display_name'),
    pictureUrl: text('picture_url'),
    language: text('language'),
    followedAt: timestamp('followed_at', { withTimezone: true }),
    unfollowedAt: timestamp('unfollowed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [unique().on(t.lineChannelId, t.lineUserId)],
);

export const inboundMessages = pgTable(
  'inbound_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    lineChannelId: uuid('line_channel_id')
      .notNull()
      .references(() => lineChannels.id, { onDelete: 'cascade' }),
    lineUserId: uuid('line_user_id').references(() => lineUsers.id, {
      onDelete: 'set null',
    }),
    eventType: text('event_type').notNull(),
    messageType: text('message_type'),
    text: text('text'),
    rawEvent: jsonb('raw_event').notNull(),
    // LINE が Webhook イベントごとに振る ID。再送でも同じ値が届くため、重複して処理しないための照合に使う。
    // この列を足す前に保存した行は NULL
    webhookEventId: text('webhook_event_id'),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    // LINE の unsend イベントで送信が取り消された時刻（unsend イベントの timestamp）。取り消し時に text と raw_event の本文を消す
    unsentAt: timestamp('unsent_at', { withTimezone: true }),
  },
  (t) => [
    // Added composite index on lineChannelId and receivedAt to prevent sequential scans when fetching recent messages per channel.
    index('inbound_messages_line_channel_id_received_at_idx').on(
      t.lineChannelId,
      t.receivedAt,
    ),
    // UNIQUE 制約ではなく一意インデックスにして、マイグレーションを CREATE UNIQUE INDEX IF NOT EXISTS にする (docs/migrations.md)。
    // NULL 同士は重複とみなされないため、webhook_event_id が NULL の既存の行は衝突しない
    uniqueIndex('inbound_messages_line_channel_id_webhook_event_id_key').on(
      t.lineChannelId,
      t.webhookEventId,
    ),
    // unsend の messageId から取り消された行を引く
    index('inbound_messages_line_channel_id_message_id_idx').on(
      t.lineChannelId,
      lineMessageIdExpr(t.rawEvent),
    ),
  ],
);

/**
 * inbound_messages.raw_event から LINE の message.id を取り出す式。
 * 検索条件がインデックスの式と食い違うと、エラーもなく全件走査に戻るため、
 * inbound_messages_line_channel_id_message_id_idx と検索条件の両方でこの関数を使う。
 */
export function lineMessageIdExpr(rawEvent: AnyPgColumn) {
  return sql`(${rawEvent} -> 'message' ->> 'id')`;
}

// LINE の unsend イベントで取り消されたメッセージ。
// unsend が message より先に、または並行して処理されても、message の側で本文とフォームの回答を消せるように記録する
export const lineUnsentMessages = pgTable(
  'line_unsent_messages',
  {
    lineChannelId: uuid('line_channel_id')
      .notNull()
      .references(() => lineChannels.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    // unsend イベントの timestamp（利用者が取り消した時刻）
    unsentAt: timestamp('unsent_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.lineChannelId, t.messageId] })],
);

// -----------------------------
// Forms (Phase 3)
// -----------------------------
export const forms = pgTable(
  'forms',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    lineChannelId: uuid('line_channel_id')
      .notNull()
      .references(() => lineChannels.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status', { enum: FORM_STATUSES }).notNull().default('draft'),
    triggerKeyword: text('trigger_keyword'),
    // $type は型の宣言だけ。保存前の検証（routes/forms.ts の validateSchema）がオブジェクトであることを保証する
    schema: jsonb('schema').$type<Record<string, unknown>>().notNull(),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // tenant_id によるフィルタリングの高速化
    index('forms_tenant_id_idx').on(t.tenantId),
    // line_channel_id と status によるフィルタリング（Webhookでのトリガーワード検索など）の高速化
    index('forms_line_channel_id_status_idx').on(t.lineChannelId, t.status),
  ],
);

/**
 * 自由入力の回答の項目名から、その回答を送った LINE の message.id への対応。送信が取り消されたときに、消す項目を引く。
 * 選択肢の回答は、利用者の文章でなくフォーム定義の値なので入れない。取り消された項目は、answers の値を null にして対応から外す。
 * この列を足す前に保存された回答の対応は無い。
 */
function answerMessageIdsColumn() {
  return jsonb('answer_message_ids')
    .$type<Record<string, string>>()
    .notNull()
    .default({});
}

export const lineSessions = pgTable(
  'line_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    lineUserId: uuid('line_user_id')
      .notNull()
      .references(() => lineUsers.id, { onDelete: 'cascade' }),
    formId: uuid('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    currentStep: text('current_step').notNull(),
    // $type は型の宣言だけ。書き込み元（lib/forms/engine.ts）がオブジェクトを保存する
    answers: jsonb('answers')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    answerMessageIds: answerMessageIdsColumn(),
    status: text('status', { enum: LINE_SESSION_STATUSES })
      .notNull()
      .default('in_progress'),
    startedAt: timestamp('started_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [unique('line_sessions_user_form_key').on(t.lineUserId, t.formId)],
);

export const submissions = pgTable(
  'submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    formId: uuid('form_id')
      .notNull()
      .references(() => forms.id, { onDelete: 'cascade' }),
    lineUserId: uuid('line_user_id')
      .notNull()
      .references(() => lineUsers.id, { onDelete: 'cascade' }),
    // $type は型の宣言だけ。書き込み元（lib/forms/engine.ts）がオブジェクトを保存する
    answers: jsonb('answers').$type<Record<string, unknown>>().notNull(),
    answerMessageIds: answerMessageIdsColumn(),
    status: text('status', { enum: SUBMISSION_STATUSES })
      .notNull()
      .default('new'),
    submittedAt: timestamp('submitted_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // Added composite index on tenantId and submittedAt to speed up quota counting and dashboard queries without sequential scans.
    index('submissions_tenant_id_submitted_at_idx').on(
      t.tenantId,
      t.submittedAt,
    ),
    // Added composite index on formId and submittedAt to optimize fetching and CSV exporting of submissions for a specific form.
    index('submissions_form_id_submitted_at_idx').on(t.formId, t.submittedAt),
    // unsend の利用者から、取り消された回答を含む行を引く
    index('submissions_line_user_id_idx').on(t.lineUserId),
  ],
);

// -----------------------------
// Contacts (Toique 運営者向け問い合わせ)
// -----------------------------
// 契約者・見込み客からの問い合わせを保存。
// 閲覧は運営者画面の Basic 認証（ADMIN_USERNAME / ADMIN_PASSWORD）を通った運営者のみ
// （middleware/auth.ts の requireOperator）。OPERATOR_EMAILS は新着の通知メールの宛先で、閲覧の可否には関わらない。
export const contacts = pgTable('contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  // ログイン済みユーザーからの問い合わせなら紐付け。未ログインは null
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  tenantId: uuid('tenant_id').references(() => tenants.id, {
    onDelete: 'set null',
  }),
  name: text('name').notNull(),
  email: text('email').notNull(),
  category: text('category', { enum: CONTACT_CATEGORIES }).notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  url: text('url'),
  status: text('status', { enum: CONTACT_STATUSES }).notNull().default('new'),
  userAgent: text('user_agent'),
  ipAddress: text('ip_address'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});
