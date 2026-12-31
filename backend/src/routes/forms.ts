import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import db from '../db.js';
import { FORM_STATUSES, forms, lineChannels } from '../schema.js';
import { checkQuota } from '../lib/quota.js';
import { FormSchemaInput } from '../lib/forms/types.js';
import { idParam, jsonBody, uuidSchema } from '../lib/validation.js';

// 名前・キーワードの長さの上限は、本番の既存データの最大長を確かめてから別途決める（Issue #1124）
// name は検証だけにして、保存値は変換しない（従来どおり前後の空白を保つ）
const formCreateBody = z.object({
  name: z.string().refine((s) => s.trim().length > 0),
  lineChannelId: uuidSchema,
  status: z.enum(FORM_STATUSES).optional(),
  triggerKeyword: z.string().nullable().optional(),
  // 中身は従来どおり validateSchema で検証する
  schema: z.unknown().refine((v) => !!v, { message: 'schema is required' }),
});

const formPatchBody = z.object({
  name: z
    .string()
    .refine((s) => s.trim().length > 0)
    .optional(),
  status: z.enum(FORM_STATUSES).optional(),
  triggerKeyword: z.string().nullable().optional(),
  schema: z.unknown().optional(),
  // 編集画面が読み込んだ時点の版。保存済みの版と違えば 409 で拒否する。
  // 版を送らない画面からの保存も受け付けるため省略できる（その場合は比較しない）
  version: z.number().int().positive().optional(),
});

// GET /:id・POST・PATCH が返す列。テーブルに足した列は、ここに書くまでレスポンスに含まれない。
const formColumns = {
  id: forms.id,
  tenantId: forms.tenantId,
  lineChannelId: forms.lineChannelId,
  name: forms.name,
  status: forms.status,
  triggerKeyword: forms.triggerKeyword,
  schema: forms.schema,
  version: forms.version,
  createdAt: forms.createdAt,
  updatedAt: forms.updatedAt,
};

function validateSchema(schema: unknown): string | null {
  const result = FormSchemaInput.safeParse(schema);
  if (!result.success) {
    return result.error.issues
      .map((i) => i.path.join('.') + ': ' + i.message)
      .join('; ');
  }
  return null;
}

// 保存済みの行と突き合わせて PATCH を拒否するなら、400 で返す文言を返す。
// schema が検証を通らないか、schema を省いて公開へ変える PATCH にだけ使う。
function rejectionFor(
  row: { schema: unknown; status: string } | undefined,
  body: z.infer<typeof formPatchBody>,
  schemaError: string | null,
): string | null {
  const publishing = body.status === 'published' && row?.status !== 'published';
  if (!schemaError) {
    return row && publishing ? validateSchema(row.schema) : null;
  }
  // 編集画面は状態だけを変えるときも schema を送る。検証を厳しくする前に保存したフォームを
  // 公開停止できるように、保存済みと同じ内容なら拒否しない。検証を通らない値は書き込まない。
  // 公開への変更は、LINE が返信を拒否するフォームを利用者に届けないように例外にしない。
  const unchanged = !!row && isDeepStrictEqual(row.schema, body.schema);
  return publishing || !unchanged ? schemaError : null;
}

// メソッドチェーンで定義する。app.get(...) を文として並べると、ルートごとのレスポンスの型が
// app の型に残らず、frontend と共有する型（src/rpc-types.ts）を導けない。
const app = new Hono()
  .get('/', async (c) => {
    const tenant = c.get('tenant');
    // ⚡ Bolt: Select only scalar fields for list endpoints to avoid loading the large JSON 'schema' column, reducing db I/O and payload size.
    const rows = await db
      .select({
        id: forms.id,
        tenantId: forms.tenantId,
        lineChannelId: forms.lineChannelId,
        name: forms.name,
        status: forms.status,
        triggerKeyword: forms.triggerKeyword,
        version: forms.version,
        createdAt: forms.createdAt,
        updatedAt: forms.updatedAt,
      })
      .from(forms)
      .where(eq(forms.tenantId, tenant.id))
      .orderBy(desc(forms.createdAt));
    return c.json(rows);
  })
  .get('/:id', idParam, async (c) => {
    const tenant = c.get('tenant');
    const id = c.req.param('id');
    const [row] = await db
      .select(formColumns)
      .from(forms)
      .where(and(eq(forms.id, id), eq(forms.tenantId, tenant.id)))
      .limit(1);
    if (!row) return c.text('Not Found', 404);
    return c.json(row);
  })
  .post('/', jsonBody(formCreateBody), async (c) => {
    const tenant = c.get('tenant');
    const body = c.req.valid('json');

    // 入力だけで決まる検証は、DB を読む前に行う
    const schemaError = validateSchema(body.schema);
    if (schemaError) return c.text(schemaError, 400);

    // line_channel がテナント配下かを確認
    const [channel] = await db
      .select({ id: lineChannels.id })
      .from(lineChannels)
      .where(
        and(
          eq(lineChannels.id, body.lineChannelId),
          eq(lineChannels.tenantId, tenant.id),
        ),
      )
      .limit(1);
    if (!channel) return c.text('lineChannelId not in this tenant', 400);

    const quota = await checkQuota(tenant.id, tenant.plan, 'forms', {
      unlimited: tenant.unlimited,
    });
    if (!quota.allowed) {
      return c.json(
        { error: 'フォームの作成上限に達しています', ...quota },
        403,
      );
    }

    const [created] = await db
      .insert(forms)
      .values({
        tenantId: tenant.id,
        lineChannelId: body.lineChannelId,
        name: body.name,
        status: body.status ?? 'draft',
        triggerKeyword: body.triggerKeyword ?? null,
        schema: body.schema as Record<string, unknown>,
      })
      .returning(formColumns);
    if (!created) throw new Error('Form insert returned no row');

    return c.json(created, 201);
  })
  .patch('/:id', idParam, jsonBody(formPatchBody), async (c) => {
    const tenant = c.get('tenant');
    const id = c.req.param('id');
    const body = c.req.valid('json');

    const update: PgUpdateSetSource<typeof forms> = {
      updatedAt: new Date(),
      version: sql`${forms.version} + 1`,
    };
    if (body.name !== undefined) update.name = body.name;
    if (body.status !== undefined) update.status = body.status;
    if (body.triggerKeyword !== undefined)
      update.triggerKeyword = body.triggerKeyword;
    const schemaError =
      body.schema === undefined ? null : validateSchema(body.schema);
    if (body.schema !== undefined && !schemaError)
      update.schema = body.schema as Record<string, unknown>;

    // 現在の状態や版を読んで判定してから書き込むまでに、並行した更新で変わらないように行をロックする
    return db.transaction(async (tx) => {
      const where = and(eq(forms.id, id), eq(forms.tenantId, tenant.id));
      const publishesStored =
        body.status === 'published' && body.schema === undefined;

      const needsRejectionCheck = !!schemaError || publishesStored;
      if (body.version !== undefined || needsRejectionCheck) {
        const [row] = await tx
          .select({
            schema: forms.schema,
            status: forms.status,
            version: forms.version,
          })
          .from(forms)
          .where(where)
          .for('update');
        if (row && body.version !== undefined && row.version !== body.version) {
          return c.json(
            {
              error:
                'このフォームは別の画面で更新されています。編集中の内容を控えてから、画面を読み込み直してください。',
            },
            409,
          );
        }
        // 版の比較のためだけに読んだ場合は呼ばない。保存済みの不正な内容を直しながら公開できなくなる
        if (needsRejectionCheck) {
          const rejection = rejectionFor(row, body, schemaError);
          if (rejection) return c.text(rejection, 400);
        }
      }

      const [updated] = await tx
        .update(forms)
        .set(update)
        .where(where)
        .returning(formColumns);

      if (!updated) return c.text('Not Found', 404);
      return c.json(updated);
    });
  })
  .delete('/:id', idParam, async (c) => {
    const tenant = c.get('tenant');
    const id = c.req.param('id');
    await db
      .delete(forms)
      .where(and(eq(forms.id, id), eq(forms.tenantId, tenant.id)));
    return c.body(null, 204);
  });

export default app;
export type FormsRoute = typeof app;
