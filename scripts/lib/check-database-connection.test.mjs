import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// check-database-connection.mjs は、.husky/pre-commit が backend のテストを飛ばすか
// どうかを決める。終了コード 3 (接続できない) だけがテストを飛ばし、0・4 はテストを
// 実行し、それ以外の失敗はコミットを止める。確認そのものの失敗 (モジュールを読めないなど) が 3 に化けると、
// フックは警告を出して終了コード 0 で抜けるため、テストが飛ばされたことに気づけない。
// その区別を固定する。
//
// `postgres` の代わりに、<dir>/node_modules/postgres に偽のモジュールを置いて
// 結果を決める。実際の DB とバックエンドの依存を CI のこのジョブに持ち込まないため。
const SCRIPT_PATH = fileURLToPath(
  new URL('./check-database-connection.mjs', import.meta.url),
);
const PRE_COMMIT_PATH = fileURLToPath(
  new URL('../../.husky/pre-commit', import.meta.url),
);
const DATABASE_URL = 'postgresql://127.0.0.1:1/db';

function writePackageJson(dir, pkg) {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
}

// 偽の `postgres` を置く。`query` は `sql\`select 1\`` の本体になる式。
function installFakePostgres(dir, { query, topLevel = '' }) {
  const pkgDir = join(dir, 'node_modules', 'postgres');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'postgres', type: 'module', main: 'index.js' }),
  );
  writeFileSync(
    join(pkgDir, 'index.js'),
    `${topLevel}
export default function postgres(url, options) {
  const sql = async () => { ${query} };
  sql.end = async () => {
    console.log(JSON.stringify({ ended: true, url, options }));
  };
  return sql;
}
`,
  );
}

function runCheck(args, env = { DATABASE_URL }) {
  // .husky/pre-commit と同じく --no-install を付ける (付けない場合の問題は
  // check-database-connection.mjs の Usage を参照)
  const result = spawnSync(
    process.execPath,
    ['--no-install', SCRIPT_PATH, ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } },
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('check-database-connection.mjs', () => {
  let moduleDir;

  beforeEach(() => {
    moduleDir = mkdtempSync(join(tmpdir(), 'check-db-connection-test-'));
    // toique の backend と同じく、postgres を依存に宣言しておく
    writePackageJson(moduleDir, { dependencies: { postgres: '^4.0.0' } });
  });

  afterEach(() => {
    rmSync(moduleDir, { recursive: true, force: true });
  });

  it('select 1 が成功したら 0 を返し、接続を閉じる', () => {
    installFakePostgres(moduleDir, { query: 'return [{ "?column?": 1 }];' });

    const result = runCheck([moduleDir]);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      ended: true,
      url: DATABASE_URL,
      options: { connect_timeout: 3, max: 1 },
    });
  });

  it('接続に失敗したら 3 を返し、エラーコードと理由を標準エラーへ出す', () => {
    installFakePostgres(moduleDir, {
      query:
        'throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" });',
    });

    const result = runCheck([moduleDir]);

    expect(result.status).toBe(3);
    expect(result.stderr.trim()).toBe(
      'ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:1',
    );
  });

  it('<dir> から postgres を解決できなければ 3 以外の失敗を返す', () => {
    const result = runCheck([moduleDir]);

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBe(3);
  });

  it('postgres の読み込みが例外を投げたら 3 以外の失敗を返す', () => {
    installFakePostgres(moduleDir, {
      topLevel: 'throw new Error("broken module");',
      query: 'return [];',
    });

    const result = runCheck([moduleDir]);

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBe(3);
    expect(result.stderr).toContain('broken module');
  });

  it('DATABASE_URL が無ければ接続を試みずに 2 を返す', () => {
    installFakePostgres(moduleDir, { query: 'return [];' });

    const result = runCheck([moduleDir], {});

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('<dir> を渡さなければ 2 を返す', () => {
    const result = runCheck([]);

    expect(result.status).toBe(2);
  });

  it('postgres が devDependencies にあれば接続を確かめる', () => {
    writePackageJson(moduleDir, { devDependencies: { postgres: '^4.0.0' } });
    installFakePostgres(moduleDir, { query: 'return [];' });

    const result = runCheck([moduleDir]);

    expect(result.status).toBe(0);
  });

  it('package.json の依存に postgres が無ければ、DATABASE_URL を見ずに 4 を返す', () => {
    writePackageJson(moduleDir, { dependencies: { pg: '^8.0.0' } });
    // node_modules にあっても、宣言が無ければ確かめない
    installFakePostgres(moduleDir, { query: 'return [];' });

    const result = runCheck([moduleDir], {});

    expect(result.status).toBe(4);
    expect(result.stdout).toBe('');
  });

  it('<dir> に package.json が無ければ 0・3・4 以外の失敗を返す', () => {
    rmSync(join(moduleDir, 'package.json'));
    installFakePostgres(moduleDir, { query: 'return [];' });

    const result = runCheck([moduleDir]);

    expect([0, 3, 4]).not.toContain(result.status);
  });
});

describe('.husky/pre-commit', () => {
  it('--no-install を付けて backend を起点に接続を確かめる', () => {
    expect(readFileSync(PRE_COMMIT_PATH, 'utf8')).toContain(
      'DATABASE_URL=$db_url bun --no-install "$(dirname "$0")/../scripts/lib/check-database-connection.mjs" backend',
    );
  });
});
