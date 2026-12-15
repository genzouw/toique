import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';

// リクエストボディを zod で検証する。
// 失敗時は既存のハンドラと同じく text の 400 を返す（frontend は res.text() で本文を表示する）。
export const jsonBody = <T extends z.ZodType>(schema: T) =>
  zValidator('json', schema, (result, c) => {
    if (!result.success) {
      const message = result.error.issues
        .map((i) => i.path.join('.') + ': ' + i.message)
        .join('; ');
      return c.text(message, 400);
    }
  });

// uuid 型の列に渡す ID が UUID の形かを確かめる。形でない値を渡すと PostgreSQL が 22P02 を返し、500 になる。
// z.uuid() はバージョン桁まで検査するが、PostgreSQL の uuid 型はバージョンを問わず受け付けるため、形だけを見る z.guid() を使う。
// uuid 列に渡す ID の検証は、パス・クエリ・ボディのどれでもこのスキーマを使う。
export const uuidSchema = z.guid();

export const isUuid = (value: string | undefined): value is string =>
  uuidSchema.safeParse(value).success;

// パスの :id を検証する。形でない ID は、GET・PATCH が存在しない ID に返すのと同じ 404 にする。
export const idParam = zValidator(
  'param',
  z.object({ id: uuidSchema }),
  (result, c) => {
    if (!result.success) return c.text('Not Found', 404);
  },
);
