// .husky/pre-commit が backend のテストを実行する前に、DATABASE_URL の DB へ
// 接続できるかを確かめる。
//
// Usage: DATABASE_URL=<url> bun --no-install scripts/lib/check-database-connection.mjs <dir>
//   <dir>: `postgres` パッケージを解決するディレクトリ (pre-commit では backend)
//   --no-install: bun はカレントディレクトリから上に node_modules が無いと、解決できない
//     パッケージをレジストリから取ってくる (auto-install)。<dir> に postgres が無いときに
//     取ってきて接続を試すと、依存の入れ忘れが 3 (接続できない) に化けるため、必ず付ける。
//
// 終了コード:
//   0: 接続して `select 1` を実行できた
//   3: 接続できなかった (DB が起動していない、認証に失敗したなど)。理由を標準エラーへ出す
//   それ以外: 確認そのものを実行できなかった (引数や DATABASE_URL が無い、モジュールを読めないなど)
//
// pre-commit は 3 のときだけテストを飛ばし、それ以外の失敗ではコミットを止める。
// モジュールの読み込みを try の外に置いているのはこのためで、try の中へ動かすと
// 読み込みの失敗も 3 になり、テストが黙って飛ばされる。
// scripts/lib/check-database-connection.test.mjs がこの区別を固定している。
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CONNECTION_FAILED = 3;

const moduleDir = process.argv[2];
if (!moduleDir) {
  console.error(
    'Usage: DATABASE_URL=<url> bun --no-install scripts/lib/check-database-connection.mjs <dir>',
  );
  process.exit(2);
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set');
  process.exit(2);
}

// このファイルの位置ではなく <dir> を起点に解決する (postgres は backend だけの依存)
const require = createRequire(resolve(moduleDir, 'package.json'));
const { default: postgres } = await import(
  pathToFileURL(require.resolve('postgres')).href
);

const sql = postgres(databaseUrl, { connect_timeout: 3, max: 1 });
try {
  await sql`select 1`;
} catch (error) {
  console.error([error.code, error.message].filter(Boolean).join(': '));
  process.exit(CONNECTION_FAILED);
}
await sql.end({ timeout: 1 });
