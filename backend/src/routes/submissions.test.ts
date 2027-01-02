import { describe, it, test, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import db from '../db.js';
import {
  tenants,
  lineChannels,
  lineUsers,
  forms,
  submissions,
} from '../schema.js';
import submissionsRoute, {
  collectExtraAnswerKeys,
  escapeCsv,
  toCsvValue,
} from './submissions.js';
import type { FormSchema } from '../lib/forms/types.js';

test('escapeCsv prevents formula injection', () => {
  expect(escapeCsv('=1+1')).toBe("'=" + '1+1');
  expect(escapeCsv('-1+1')).toBe("'-" + '1+1');
  expect(escapeCsv('+1+1')).toBe("'+1+1");
  expect(escapeCsv('@SUM(1,1)')).toBe('"\'@' + 'SUM(1,1)"');
  expect(escapeCsv('\t=1+1')).toBe("'\t=" + '1+1');
  expect(escapeCsv('\r=1+1')).toBe('"\'' + '\r=' + '1+1"');
  expect(escapeCsv('\n=1+1')).toBe('"\'' + '\n=' + '1+1"');
  expect(escapeCsv('  =1+1')).toBe("'  =1+1");
  expect(escapeCsv('\t\t+1+1')).toBe("'\t\t+1+1");
});

test('escapeCsv handles primitives and quotes', () => {
  expect(escapeCsv(null)).toBe('');
  expect(escapeCsv(undefined)).toBe('');
  expect(escapeCsv(42)).toBe('42');
  expect(escapeCsv('hello')).toBe('hello');
  expect(escapeCsv('a,b')).toBe('"a,b"');
  expect(escapeCsv('he said "hi"')).toBe('"he said ""hi"""');
});

test('escapeCsv preserves numeric types without formula-injection escape', () => {
  // 負の数値は number 型のまま渡れば '-' エスケープを受けない (Excel で数値計算可能)
  expect(escapeCsv(-100)).toBe('-100');
  expect(escapeCsv(0)).toBe('0');
  expect(escapeCsv(3.14)).toBe('3.14');
  // NaN / Infinity は CSV で意味のある表現ができないため空文字列にフォールバック
  expect(escapeCsv(Number.NaN)).toBe('');
  expect(escapeCsv(Number.POSITIVE_INFINITY)).toBe('');
  expect(escapeCsv(Number.NEGATIVE_INFINITY)).toBe('');
});

test('escapeCsv handles boolean values', () => {
  expect(escapeCsv(true)).toBe('true');
  expect(escapeCsv(false)).toBe('false');
});

test('toCsvValue normalizes unknown values to CsvExportableValue', () => {
  // プリミティブはそのまま型を保持
  expect(toCsvValue('hello')).toBe('hello');
  expect(toCsvValue(42)).toBe(42);
  expect(toCsvValue(true)).toBe(true);
  expect(toCsvValue(false)).toBe(false);
  // 答えていない項目は undefined のまま (escapeCsv 側で空文字列扱い)
  expect(toCsvValue(undefined)).toBeUndefined();
  // 送信が取り消された回答は、答えていない項目と区別する
  expect(toCsvValue(null)).toBe('送信が取り消されました');
  // 想定外の object / array は JSON 文字列化してフォールバック
  expect(toCsvValue({ a: 1 })).toBe('{"a":1}');
  expect(toCsvValue([1, 2, 3])).toBe('[1,2,3]');
});

test('collectExtraAnswerKeys returns keys missing from the known keys in ascending order', () => {
  expect(
    collectExtraAnswerKeys(
      [
        { category: 'watch', zeta: 'z', old_brand: 'Rolex' },
        { category: 'bag', alpha: 'a', old_brand: 'Hermes' },
      ],
      ['category'],
    ),
  ).toEqual(['alpha', 'old_brand', 'zeta']);
});

test('collectExtraAnswerKeys returns an empty array when every key is known', () => {
  expect(collectExtraAnswerKeys([{ a: '1' }, {}], ['a', 'b'])).toEqual([]);
  expect(collectExtraAnswerKeys([], ['a'])).toEqual([]);
});

test('collectExtraAnswerKeys ignores answers that are not plain objects', () => {
  expect(
    collectExtraAnswerKeys(
      [null, undefined, 'text', 42, ['x', 'y'], { legacy: '1' }],
      [],
    ),
  ).toEqual(['legacy']);
});

const sampleSchema: FormSchema = {
  startStep: 'category',
  steps: {
    category: {
      type: 'choice',
      prompt: 'カテゴリ',
      field: 'category',
      choices: [
        { label: '時計', value: 'watch', next: 'brand' },
        { label: 'バッグ', value: 'bag', next: 'brand' },
      ],
    },
    brand: {
      type: 'text',
      prompt: 'ブランド',
      field: 'brand',
      next: 'note',
    },
    note: {
      type: 'text',
      prompt: '備考',
      field: 'note',
      next: 'complete',
    },
    // 孤立 (visited 外) ステップ — トラバース外フィールド抽出のカバレッジ用
    orphan: {
      type: 'text',
      prompt: '孤立',
      field: 'orphan',
      next: 'complete',
    },
    complete: {
      type: 'end',
      thanks: 'ありがとう',
    },
  },
};

let tenantId: string;
let otherTenantId: string;
let channelRowId: string;
let lineUserRowId: string;
let formId: string;

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('tenant', {
      id: tenantId,
      name: 'Sub Test',
      plan: 'free',
      role: 'admin',
      unlimited: false,
    });
    c.set('authUser', {
      id: '00000000-0000-0000-0000-000000000000',
      email: 't@t.test',
      name: 'Test',
    });
    await next();
  });
  app.route('/api/v1/submissions', submissionsRoute);
  return app;
}

async function seed() {
  const [t1] = await db
    .insert(tenants)
    .values({ name: 'Sub Test T1' })
    .returning({ id: tenants.id });
  tenantId = t1!.id;
  const [t2] = await db
    .insert(tenants)
    .values({ name: 'Sub Test T2' })
    .returning({ id: tenants.id });
  otherTenantId = t2!.id;

  const [ch] = await db
    .insert(lineChannels)
    .values({
      tenantId,
      channelId: 'sub-test-ch',
      channelSecret: 's',
      channelAccessToken: 't',
      displayName: 'Sub Test',
    })
    .returning({ id: lineChannels.id });
  channelRowId = ch!.id;

  const [u] = await db
    .insert(lineUsers)
    .values({
      lineChannelId: channelRowId,
      lineUserId: 'U-sub-test',
    })
    .returning({ id: lineUsers.id });
  lineUserRowId = u!.id;

  const [f] = await db
    .insert(forms)
    .values({
      tenantId,
      lineChannelId: channelRowId,
      name: '査定/2026 "α"',
      status: 'published',
      schema: sampleSchema as unknown as Record<string, unknown>,
    })
    .returning({ id: forms.id });
  formId = f!.id;
}

async function cleanup() {
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  await db.delete(tenants).where(eq(tenants.id, otherTenantId));
}

describe('submissions route', () => {
  beforeEach(async () => {
    await seed();
  });

  afterEach(async () => {
    await cleanup();
  });

  it('GET /api/v1/submissions returns rows scoped to current tenant, ordered desc', async () => {
    await db.insert(submissions).values([
      {
        tenantId,
        formId,
        lineUserId: lineUserRowId,
        answers: { category: 'watch', brand: 'Rolex' },
        status: 'new',
        submittedAt: new Date('2026-04-15T10:00:00Z'),
      },
      {
        tenantId,
        formId,
        lineUserId: lineUserRowId,
        answers: { category: 'bag', brand: 'Hermes' },
        status: 'new',
        submittedAt: new Date('2026-04-16T10:00:00Z'),
      },
    ]);

    const app = buildApp();
    const res = await app.request('/api/v1/submissions');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{
      answers: Record<string, string>;
    }>;
    expect(body).toHaveLength(2);
    expect(body[0]!.answers.brand).toBe('Hermes'); // newer first
    expect(body[1]!.answers.brand).toBe('Rolex');
  });

  it('GET /export returns 400 when formId is missing', async () => {
    const app = buildApp();
    const res = await app.request('/api/v1/submissions/export');
    expect(res.status).toBe(400);
  });

  it('GET /export returns 404 when form does not belong to tenant', async () => {
    const app = buildApp();
    const res = await app.request(
      `/api/v1/submissions/export?formId=00000000-0000-0000-0000-000000000000`,
    );
    expect(res.status).toBe(404);
  });

  it('GET /export returns CSV with header, formula-escaped values and Content-Disposition', async () => {
    await db.insert(submissions).values([
      {
        tenantId,
        formId,
        lineUserId: lineUserRowId,
        answers: {
          category: 'watch',
          brand: '=cmd|"/c calc"!A1', // formula injection payload
          note: 'plain',
        },
        status: 'new',
        submittedAt: new Date('2026-04-16T10:00:00Z'),
      },
      {
        tenantId,
        formId,
        lineUserId: lineUserRowId,
        answers: { category: 'bag', brand: 'Hermes' }, // note 欠落 → '' に
        status: 'done',
        submittedAt: new Date('2026-04-15T10:00:00Z'),
      },
    ]);

    const app = buildApp();
    const res = await app.request(
      `/api/v1/submissions/export?formId=${formId}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    const disposition = res.headers.get('content-disposition') ?? '';
    // 非ASCII (日本語) は '_' にフォールバック
    expect(disposition).toContain('attachment');
    expect(disposition).toMatch(/filename\*=UTF-8''/);

    const buf = new Uint8Array(await res.arrayBuffer());
    // BOM 付き (UTF-8 BOM = EF BB BF)
    expect(buf[0]).toBe(0xef);
    expect(buf[1]).toBe(0xbb);
    expect(buf[2]).toBe(0xbf);

    // TextDecoder('utf-8') は ignoreBOM=false の挙動で BOM を消費するため slice 不要
    const text = new TextDecoder('utf-8').decode(buf);
    const lines = text.split('\r\n');
    // header + 2 行
    expect(lines).toHaveLength(3);

    // ヘッダ: 受信日時, ステータス, トラバース順 (category, brand, note), 孤立(orphan)
    expect(lines[0]).toBe('受信日時,ステータス,category,brand,note,orphan');

    // 1 行目 (新しい順) — formula injection 値はクォートと '" でエスケープ
    expect(lines[1]).toContain('"\'=cmd|""/c calc""!A1"');
    expect(lines[1]).toContain('plain');

    // 2 行目 — 欠落 note は空文字列、orphan も空
    expect(lines[2]!.endsWith(',,')).toBe(true);
  });

  it('GET /export appends answer keys that are no longer in the form schema', async () => {
    // 項目名変更前の回答は旧キー (old_brand) を持ち、現在の schema には brand しかない
    await db.insert(submissions).values([
      {
        tenantId,
        formId,
        lineUserId: lineUserRowId,
        answers: { category: 'watch', brand: 'Omega', note: 'new' },
        status: 'new',
        submittedAt: new Date('2026-04-17T10:00:00Z'),
      },
      {
        tenantId,
        formId,
        lineUserId: lineUserRowId,
        answers: { category: 'bag', old_brand: 'Hermes', old_memo: 'a,b' },
        status: 'done',
        submittedAt: new Date('2026-04-15T10:00:00Z'),
      },
    ]);

    const app = buildApp();
    const res = await app.request(
      `/api/v1/submissions/export?formId=${formId}`,
    );
    expect(res.status).toBe(200);
    const text = new TextDecoder('utf-8').decode(
      new Uint8Array(await res.arrayBuffer()),
    );
    const lines = text.split('\r\n');
    expect(lines).toHaveLength(3);
    // 現在の schema の列の後ろに、回答にだけあるキーが昇順で並ぶ
    expect(lines[0]).toBe(
      '受信日時,ステータス,category,brand,note,orphan,old_brand,old_memo',
    );
    // 新しい回答は旧キーの列が空
    expect(lines[1]).toBe('2026-04-17T10:00:00.000Z,new,watch,Omega,new,,,');
    // 古い回答は旧キーの値が出る (新しいキーの列は空)
    expect(lines[2]).toBe('2026-04-15T10:00:00.000Z,done,bag,,,,Hermes,"a,b"');
  });

  it('送信が取り消された回答は、一覧では null、CSV では答えていない項目と区別できる文言にする', async () => {
    await db.insert(submissions).values({
      tenantId,
      formId,
      lineUserId: lineUserRowId,
      // note と orphan は答えていない
      answers: { category: 'watch', brand: null },
      status: 'new',
      submittedAt: new Date('2026-04-17T10:00:00Z'),
    });

    const app = buildApp();
    const list = await app.request('/api/v1/submissions');
    expect(await list.json()).toMatchObject([
      { answers: { category: 'watch', brand: null } },
    ]);

    const res = await app.request(
      `/api/v1/submissions/export?formId=${formId}`,
    );
    const text = new TextDecoder('utf-8').decode(
      new Uint8Array(await res.arrayBuffer()),
    );
    expect(text.split('\r\n')[1]).toBe(
      '2026-04-17T10:00:00.000Z,new,watch,送信が取り消されました,,',
    );
  });

  it('GET /export keeps the original columns when no answer has extra keys', async () => {
    await db.insert(submissions).values({
      tenantId,
      formId,
      lineUserId: lineUserRowId,
      answers: { category: 'watch' },
      status: 'new',
      submittedAt: new Date('2026-04-17T10:00:00Z'),
    });

    const app = buildApp();
    const res = await app.request(
      `/api/v1/submissions/export?formId=${formId}`,
    );
    const text = new TextDecoder('utf-8').decode(
      new Uint8Array(await res.arrayBuffer()),
    );
    expect(text.split('\r\n')[0]).toBe(
      '受信日時,ステータス,category,brand,note,orphan',
    );
  });

  it('GET /export preserves numeric values without formula-injection escape', async () => {
    // 将来 number 型 step が追加された場合に備えた回帰テスト
    // answers は jsonb なので数値型はそのまま保持される
    await db.insert(submissions).values([
      {
        tenantId,
        formId,
        lineUserId: lineUserRowId,
        answers: {
          category: 'watch',
          brand: 'Rolex',
          note: -100, // 負の数値: '-' エスケープされず "-100" のまま出力されるべき
        },
        status: 'new',
        submittedAt: new Date('2026-04-17T10:00:00Z'),
      },
    ]);

    const app = buildApp();
    const res = await app.request(
      `/api/v1/submissions/export?formId=${formId}`,
    );
    expect(res.status).toBe(200);
    const text = new TextDecoder('utf-8').decode(
      new Uint8Array(await res.arrayBuffer()),
    );
    const lines = text.split('\r\n');
    // 値の行に "-100" がそのまま含まれ、"'-100" にエスケープされていないこと
    expect(lines[1]).toContain(',-100,');
    expect(lines[1]).not.toContain("'-100");
  });
});
