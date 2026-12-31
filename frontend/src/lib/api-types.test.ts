import { describe, expect, it } from 'vitest';
import type {
  AdminMe,
  ContactSubmitResult,
  CreatedLineChannel,
  UpdatedLineChannel,
} from '../../../backend/rpc-types/rpc-types.js';

// 画面が値を読まないレスポンスは、項目が backend から外れても他のコードが型エラーにならない。
// ここで項目を参照し、typecheck で検出する。
describe('画面が読まないレスポンスの型', () => {
  it('backend が返す項目を持つ', () => {
    const adminMeOk: AdminMe['ok'] = true;
    const submittedOk: ContactSubmitResult['ok'] = true;
    const createdName: CreatedLineChannel['displayName'] = '';
    const updatedName: UpdatedLineChannel['displayName'] = '';

    expect(adminMeOk).toBe(true);
    expect(submittedOk).toBe(true);
    expect(createdName).toBe('');
    expect(updatedName).toBe('');
  });
});
