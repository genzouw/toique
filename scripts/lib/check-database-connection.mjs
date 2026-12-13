// .husky/pre-commit が backend のテストを実行する前に、DATABASE_URL の DB へ
// 接続できるかを確かめる。終了コードによる分岐は scripts/lib/backend-tests.sh にある。
//
// Usage: DATABASE_URL=<url> bun --no-install scripts/lib/check-database-connection.mjs <dir>
//   <dir>: `postgres` パッケージを解決するディレクトリ (pre-commit では backend)
//   --no-install: bun はカレントディレクトリから上に node_modules が無いと、解決できない
//     パッケージをレジストリから取ってくる (auto-install)。<dir> に postgres が無いときに
//     取ってきて接続を試すと、依存の入れ忘れが 3 (接続できない) に化けるため、必ず付ける。
//
// 終了コード:
//   0: 接続して `select 1` を実行できた
//   3: 接続できなかった (DB が起動していない、認証に失敗した、`select 1` が期限内に終わらない
//      など)。理由を標準エラーへ出す
//   4: <dir>/package.json の依存に postgres が無い。接続を確かめる手段が無いため、
//      DATABASE_URL を見ずに返す (scripts/apply-template.sh の適用先で、backend が
//      別のドライバを使う、または DB を使わない場合)
//   それ以外: 確認そのものを実行できなかった (引数や DATABASE_URL・package.json が無い、
//     モジュールを読めないなど)
//
// pre-commit は 3 のときだけテストを飛ばし、0 と 4 ではテストを実行し、それ以外の失敗では
// コミットを止める。モジュールの読み込みを try の外に置いているのはこのためで、try の中へ
// 動かすと読み込みの失敗も 3 になり、テストが黙って飛ばされる。依存の有無を node_modules
// ではなく package.json で判定するのも同じ理由で、依存の入れ忘れを 4 に化けさせないため。
// scripts/lib/check-database-connection.test.mjs がこの区別を固定している。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CONNECTION_FAILED = 3;
const DRIVER_NOT_DECLARED = 4;

const moduleDir = process.argv[2];
if (!moduleDir) {
  console.error(
    'Usage: DATABASE_URL=<url> bun --no-install scripts/lib/check-database-connection.mjs <dir>',
  );
  process.exit(2);
}

const { dependencies = {}, devDependencies = {} } = JSON.parse(
  readFileSync(resolve(moduleDir, 'package.json'), 'utf8'),
);
if (!('postgres' in dependencies) && !('postgres' in devDependencies)) {
  console.error(`postgres is not a dependency of ${moduleDir}/package.json`);
  process.exit(DRIVER_NOT_DECLARED);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error(
    'DATABASE_URL is not set. Export it, or add a DATABASE_URL line to .env.example',
  );
  process.exit(2);
}

// このファイルの位置ではなく <dir> を起点に解決する (postgres は backend だけの依存)
const require = createRequire(resolve(moduleDir, 'package.json'));
const { default: postgres } = await import(
  pathToFileURL(require.resolve('postgres')).href
);

// connect_timeout が制限するのは接続の確立までで、その後に DB が応答しなくなった場合は
// query_timeout で打ち切る (postgres 4.1.0 以降。それより前の版では無視される)
const sql = postgres(databaseUrl, {
  connect_timeout: 3,
  query_timeout: 3,
  max: 1,
});
try {
  await sql`select 1`;
} catch (error) {
  console.error([error.code, error.message].filter(Boolean).join(': '));
  process.exit(CONNECTION_FAILED);
}
await sql.end({ timeout: 1 });
