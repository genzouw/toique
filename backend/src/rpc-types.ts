// frontend が import type で参照する、API のレスポンスの型。ルートの定義から導くため、
// backend でレスポンスの形を変えると、その項目を読む frontend のコードが型エラーになる。
// build:rpc-types が .d.ts を生成し、frontend はそれを読む。このファイルには値を書かない。
import type { hc, InferResponseType } from 'hono/client';
import type { FormsRoute } from './routes/forms.js';

type FormsClient = ReturnType<typeof hc<FormsRoute>>;

export type FormListItem = InferResponseType<
  FormsClient['index']['$get'],
  200
>[number];
