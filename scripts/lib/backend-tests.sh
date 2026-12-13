#!/bin/sh
# このファイルは実行せず、`.` (source) して使うライブラリスクリプトである。
# .husky/pre-commit (POSIX sh) から source されるため、POSIX 互換の構文のみを使用すること。
#
# backend のテストを、DB に接続できるかどうかで実行するか飛ばすかを決めて実行する。
# 分岐をフックから切り出しているのは、scripts/lib/backend-tests.test.mjs で
# 偽の bun を使って固定するため。

# Usage: run_backend_tests <backend ディレクトリ> <check-database-connection.mjs のパス>
# リポジトリのルートをカレントディレクトリにして呼ぶ (.env.example をそこから読む)。
#
# 接続確認の終了コード (定義は check-database-connection.mjs) ごとに次のように扱う。
#   0: テストを実行する
#   3: DB に接続できないため、テストだけを飛ばして 0 を返す。CI の backend ジョブが
#      DB 付きで必ず実行する。型検査と、秘密情報・禁止ファイルの検査は飛ばさない。
#      --no-verify でフックごと回避されると、それらの検査も一緒に飛ぶため
#   4: backend が postgres に依存しないため確認できない。テストをそのまま実行する
#   それ以外: 確認自体を実行できなかった。「DB なし」に紛れさせず、その終了コードを返す
# テストが失敗したときは、テストの終了コードを返す。
run_backend_tests() {
  backend_dir=$1
  db_probe_script=$2

  # backend のテストの多くは実 DB に接続する (backend/src/db.ts が DATABASE_URL を読む)。
  # DATABASE_URL を export していない開発者もコミットできるよう、未設定なら
  # .env.example の値 (compose.yml の db サービスへホストから繋ぐ URL) を使う。
  # どちらも無ければ空のまま渡し、postgres に依存する backend なら接続確認が
  # 終了コード 2 で止める。
  db_url=${DATABASE_URL:-}
  if [ -z "$db_url" ] && [ -f .env.example ]; then
    db_url=$(sed -n 's/^DATABASE_URL=//p' .env.example)
  fi

  db_probe_rc=0
  db_probe_error=$(DATABASE_URL=$db_url bun --no-install "$db_probe_script" "$backend_dir" 2>&1 >/dev/null) || db_probe_rc=$?

  case $db_probe_rc in
    0)
      echo "🧪 Running backend tests..."
      (cd "$backend_dir" && DATABASE_URL=$db_url bun run test) || return
      ;;
    3)
      echo "⚠️  Skipping backend tests: cannot connect to the database ($db_probe_error). CI runs them."
      echo "   To run them locally: start the database with docker compose up -d db and check DATABASE_URL"
      ;;
    4)
      # .env.example の値は postgres に接続する前提のものなので渡さない
      echo "🧪 Running backend tests..."
      (cd "$backend_dir" && bun run test) || return
      ;;
    *)
      echo "🚨 Failed to check the database connection for backend tests (exit $db_probe_rc):"
      echo "$db_probe_error"
      return "$db_probe_rc"
      ;;
  esac
}
