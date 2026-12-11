#!/bin/bash
set -eu
set -o pipefail

# リストア検証スクリプト
# GCSから最新バックアップをダウンロードし、テスト用DBにリストアして整合性を検証する

# 環境変数のチェック
if [ -z "${GCS_BUCKET:-}" ]; then
  echo "Error: GCS_BUCKET is not set."
  exit 1
fi

if [ -z "${POSTGRES_HOST:-}" ] || [ -z "${POSTGRES_USER:-}" ] || [ -z "${POSTGRES_PASSWORD:-}" ] || [ -z "${POSTGRES_DB:-}" ]; then
  echo "Error: Database connection variables are not set."
  exit 1
fi

POSTGRES_PORT="${POSTGRES_PORT:-5432}"
export PGPASSWORD="${POSTGRES_PASSWORD}"

# Cloud Run Jobs では Workload Identity (ADC) で自動認証される。
# ローカル開発では gcloud auth application-default login の ADC を利用。

# 最新のバックアップファイルを特定
echo "Searching for latest backup in gs://${GCS_BUCKET}/..."
# `gcloud storage ls` の失敗（権限不足・バケット不在など）を「バックアップ無し」と
# 区別するため、終了コードを握りつぶさずに取得する。
if ! BACKUP_LIST=$(gcloud storage ls "gs://${GCS_BUCKET}/"); then
  echo "Error: Failed to list gs://${GCS_BUCKET}/. Check bucket name and the storage.objects.list permission."
  exit 1
fi
LATEST_BACKUP=$(printf '%s\n' "${BACKUP_LIST}" | grep '\.sql\.gz$' | sort | tail -n 1 || true)

# バックアップが無い状態は「検証できていない」ので成功扱いにしない。
if [ -z "${LATEST_BACKUP}" ]; then
  echo "Error: No backup files found in gs://${GCS_BUCKET}/. Backups are not being created or are not readable."
  exit 1
fi

echo "Latest backup: ${LATEST_BACKUP}"

BACKUP_FILENAME=$(basename "${LATEST_BACKUP}")

# 鮮度の検査
# 復元できても古いファイルであれば、db-backup ジョブが止まっていることに気づけない。
# backup.sh はファイル名に JST の日時を入れ、毎日 3:00 JST に起動するため、
# 24 時間に余裕の 2 時間を足した値より古ければ失敗させる。
MAX_BACKUP_AGE_HOURS=26
if [[ ! "${BACKUP_FILENAME}" =~ _backup_([0-9]{8}_[0-9]{6})\.sql\.gz$ ]]; then
  echo "Error: Cannot read the timestamp from ${BACKUP_FILENAME}."
  exit 1
fi
BACKUP_TIMESTAMP="${BASH_REMATCH[1]}"
# 形式が合うだけの存在しない日時（例: 20261399_999999）を弾く。
# JST の日時として解析し、同じ書式へ戻した値が元と一致することを確かめる。
# 解析できない場合と、繰り上がって別の日時になる場合のどちらも不一致として扱う。
PARSED_TIMESTAMP=$(TZ=JST-9 date -d "${BACKUP_TIMESTAMP:0:4}-${BACKUP_TIMESTAMP:4:2}-${BACKUP_TIMESTAMP:6:2} ${BACKUP_TIMESTAMP:9:2}:${BACKUP_TIMESTAMP:11:2}:${BACKUP_TIMESTAMP:13:2}" +%Y%m%d_%H%M%S 2>/dev/null ||
  TZ=JST-9 date -j -f %Y%m%d_%H%M%S "${BACKUP_TIMESTAMP}" +%Y%m%d_%H%M%S 2>/dev/null || true)
if [ "${PARSED_TIMESTAMP}" != "${BACKUP_TIMESTAMP}" ]; then
  echo "Error: ${BACKUP_FILENAME} has an invalid timestamp."
  exit 1
fi
CUTOFF_EPOCH=$(($(date +%s) - MAX_BACKUP_AGE_HOURS * 3600))
# 同じ書式の文字列にして比較する。エポック秒の指定は GNU date が -d @秒、BSD date が -r 秒。
CUTOFF_TIMESTAMP=$(TZ=JST-9 date -d "@${CUTOFF_EPOCH}" +%Y%m%d_%H%M%S 2>/dev/null ||
  TZ=JST-9 date -r "${CUTOFF_EPOCH}" +%Y%m%d_%H%M%S)
if [[ "${BACKUP_TIMESTAMP}" < "${CUTOFF_TIMESTAMP}" ]]; then
  echo "Error: Latest backup is older than ${MAX_BACKUP_AGE_HOURS} hours: ${BACKUP_FILENAME}. Check the db-backup job."
  exit 1
fi

# バックアップファイルをダウンロード
DOWNLOAD_PATH="/tmp/${BACKUP_FILENAME}"
SQL_PATH="/tmp/${BACKUP_FILENAME%.gz}"
RESTORE_SQL_PATH="${SQL_PATH}.restore"

# 一時ファイルのクリーンアップ（正常終了・エラー時の両方で実行）
cleanup() {
  rm -f "${DOWNLOAD_PATH}" "${SQL_PATH}" "${RESTORE_SQL_PATH}"
}
trap cleanup EXIT

echo "Downloading ${BACKUP_FILENAME}..."
gcloud storage cp "${LATEST_BACKUP}" "${DOWNLOAD_PATH}"

# gzip整合性チェック
echo "Verifying gzip integrity..."
gzip -t "${DOWNLOAD_PATH}"
echo "Integrity check passed."

# 解凍
gunzip -f "${DOWNLOAD_PATH}"

# リストア前にDBを初期化（冪等性の確保）
echo "Cleaning target database ${POSTGRES_DB}..."
psql -h "${POSTGRES_HOST}" -p "${POSTGRES_PORT}" -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -v ON_ERROR_STOP=1 -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"

# 所有者・権限の文を取り除く。
# backup.sh は pg_dump に --no-owner / --no-acl を付けていないため、ダンプには本番側の
# ロールを参照する `ALTER ... OWNER TO` / `GRANT` / `REVOKE` が含まれる。リストア先には
# そのロールが存在せず、ON_ERROR_STOP=1 では最初の文で必ず失敗する。
# 所有者と権限はデータの復元可否に影響しないため、検証対象から外す。
# COPY ... FROM stdin; から \. までの行はデータなので、内容に関わらず変更しない。
awk '
  in_copy { print; if ($0 == "\\.") in_copy = 0; next }
  /^COPY .* FROM stdin;$/ { in_copy = 1; print; next }
  /^ALTER .* OWNER TO .*;$/ { next }
  /^(GRANT|REVOKE) / { next }
  /^ALTER DEFAULT PRIVILEGES / { next }
  { print }
' "${SQL_PATH}" > "${RESTORE_SQL_PATH}"

# リストア実行
# psql -f は既定で ON_ERROR_STOP が無効で、SQL がエラーになっても最後まで流して
# 終了コード 0 で終わる。部分的な失敗を成功扱いにしないため、最初のエラーで止める。
# 失敗時は set -e によりスクリプト全体が非 0 で終了する。
echo "Restoring backup to ${POSTGRES_DB}..."
psql -h "${POSTGRES_HOST}" -p "${POSTGRES_PORT}" -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -v ON_ERROR_STOP=1 -f "${RESTORE_SQL_PATH}"

echo "Restore completed successfully."

# 整合性チェック: テーブル数の確認
TABLE_COUNT=$(psql -h "${POSTGRES_HOST}" -p "${POSTGRES_PORT}" -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -t -c \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';")
TABLE_COUNT=$(echo "${TABLE_COUNT}" | tr -d ' ')

if [ "${TABLE_COUNT}" -eq 0 ]; then
  echo "Error: No tables found after restore."
  exit 1
fi

echo "Verification: ${TABLE_COUNT} tables found."

# 統計情報を最新化（n_live_tupの精度向上のため）
psql -h "${POSTGRES_HOST}" -p "${POSTGRES_PORT}" -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c "ANALYZE;"

# 整合性チェック: 各テーブルのレコード数
echo ""
echo "=== Table record counts ==="
psql -h "${POSTGRES_HOST}" -p "${POSTGRES_PORT}" -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -t -c \
  "SELECT schemaname || '.' || relname AS table, n_live_tup AS rows
   FROM pg_stat_user_tables ORDER BY relname;" | while read -r line; do
  if [ -n "${line}" ]; then
    echo "  ${line}"
  fi
done
echo "==========================="

echo ""
echo "Restore test completed successfully."
echo "  Backup file: ${BACKUP_FILENAME}"
echo "  Tables restored: ${TABLE_COUNT}"
