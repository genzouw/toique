# データベースバックアップ設定

このプロジェクトでは、データベースのバックアップを Google Cloud Storage (GCS) に保存する仕組みを提供しています。

## アーキテクチャ

本番環境では **Cloud Run Jobs + Cloud Scheduler** を利用して、毎日午前 3 時 (JST) に自動バックアップを実行します。

- **Cloud Run Jobs**: `backup/backup.sh` を実行するコンテナジョブ
- **Cloud Scheduler**: ジョブの定期実行トリガー（cron: `0 3 * * *`）
- **Workload Identity**: サービスアカウント (`backup-job@{PROJECT_ID}.iam.gserviceaccount.com`) による ADC 認証
- **Secret Manager**: DB 接続情報の安全な管理

```text
Cloud Scheduler (0 3 * * *) → Cloud Run Jobs → pg_dump → GCS バケット
```

## 取り消されたメッセージの消し直し

LINE の送信取り消しを記録した後に消去だけが失敗すると、DB に次の内容が残ります。
`backup/backup.sh` は `pg_dump` の前に `backup/erase-unsent-messages.sql` を実行し、残った内容を消します。

- `inbound_messages` に保存したメッセージの本文
- `line_sessions` と `submissions` に保存した、フォームの自由入力の回答

消し直しの条件と、失敗したときの動作は次のとおりです。

- `BACKUP_DATABASE_URL` のロールには、`inbound_messages`・`line_sessions`・`submissions` の `SELECT` と `UPDATE`、`line_users`・`line_unsent_messages` の `SELECT` が必要です。
- 消し直しは、メッセージの本文、`line_sessions` の回答、`submissions` の回答の順に、1 文ずつコミットします。途中の文が失敗しても、それより前の文による消去は取り消されません。失敗した文と、その後の文が対象にする内容は、消えないままダンプに入ります。
- 消し直しに失敗した場合も、バックアップは取得してアップロードします。その後ジョブは非 0 で終了します。Cloud Run Jobs の再試行でジョブ全体がやり直されるため、同じ日のバックアップが複数できることがあります。
- 消し直しより前に取得したバックアップに含まれる本文と回答は、取得から約 37 日残ります。ライフサイクルが 30 日で削除したファイルも、GCS の [soft delete](https://docs.cloud.google.com/storage/docs/soft-delete)（削除したファイルを一定期間は復元できる機能）により、さらに 7 日保持されるためです。soft delete の期間は `infra/main.ts` で指定しておらず、GCS の既定値です。

## インフラ構成 (CDKTF)

すべてのリソースは `infra/main.ts` で CDKTF により管理されています。

| リソース                                                      | 説明                                                      |
| ------------------------------------------------------------- | --------------------------------------------------------- |
| `ServiceAccount (backup-job)`                                 | Cloud Run Jobs 用サービスアカウント                       |
| `StorageBucketIamMember (storage.objectCreator)`              | GCS 書き込み権限（バックアップ用バケットのみ）            |
| `SecretManagerSecretIamMember (secretmanager.secretAccessor)` | Secret Manager 読み取り権限（`BACKUP_DATABASE_URL` のみ） |
| `CloudRunV2Job (db-backup)`                                   | バックアップジョブ定義                                    |
| `CloudSchedulerJob (db-backup-daily)`                         | 定期実行スケジューラ                                      |
| `StorageBucket (db-backups)`                                  | バックアップファイル保存先（30 日ライフサイクル）         |

### デプロイ手順

```bash
cd infra
npm install
gcloud auth application-default login
./bin/cdktf deploy
```

## Secret Manager に必要なシークレット

Cloud Run Jobs の環境変数として以下のシークレットを Secret Manager に登録してください。

| シークレット名        | 説明                                                                           |
| --------------------- | ------------------------------------------------------------------------------ |
| `BACKUP_DATABASE_URL` | DB 接続文字列 (例: `postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require`) |

> ⚠️ **アプリ用 `DATABASE_URL` とは別の Secret として管理する**
>
> Neon の **pooler endpoint** (`...-pooler.<region>.aws.neon.tech`) はセッション制御の制約で
> `pg_dump` が失敗するケースがあるため、バックアップ用には **direct connection endpoint**
> (`pooler` 無し) を使う必要がある。アプリ用の `DATABASE_URL` (pooler 経由) とは
> 接続先が異なるため、独立した Secret として `BACKUP_DATABASE_URL` を作成する。

```bash
# 接続情報を変数にセット (HOST は `-pooler` 無しの direct connection endpoint)
PG_USER='YOUR_USER'
PG_PASSWORD='YOUR_PASSWORD'
PG_HOST='YOUR_DIRECT_HOST.neon.tech' # ⚠️ pooler endpoint ではなく direct を指定
PG_DB='YOUR_DATABASE'

URL="postgresql://${PG_USER}:${PG_PASSWORD}@${PG_HOST}/${PG_DB}?sslmode=require"

# Secret 作成 + 値投入 (printf でログ漏洩を避ける)
gcloud secrets create BACKUP_DATABASE_URL --project=<GCP_PROJECT_ID> --replication-policy=automatic
printf '%s' "${URL}" | gcloud secrets versions add BACKUP_DATABASE_URL --data-file=- --project=<GCP_PROJECT_ID>
```

## 手動実行

Cloud Run Jobs を手動で実行するには:

```bash
gcloud run jobs execute db-backup --region=asia-northeast1 --project=<GCP_PROJECT_ID>
```

## CI/CD

`main` ブランチへのマージ時に、GitHub Actions (`.github/workflows/deploy.yml`) が:

1. `backup/Dockerfile` からイメージをビルド
2. Artifact Registry にプッシュ
3. Cloud Run Job のイメージを更新

## ローカル開発

ローカル環境でバックアップをテストする場合は、`docker compose` の `backup` プロファイルを使用します。

### 前提条件

`gcloud` CLI がインストールされていること。ADC（Application Default Credentials）で GCS への認証を行います。

```bash
# 初回のみ: ADC を取得（ブラウザでGoogleアカウント認証）
gcloud auth application-default login
```

> **注意**: GCS バケットへのアクセスには、利用する Google アカウントに `roles/storage.objectCreator`（書き込み）または `roles/storage.objectViewer`（読み取り）が付与されている必要があります。

### 実行

> **注意**: `GCS_BUCKET` には検証用のバケットを指定してください。本番のバックアップ先（`<GCP_PROJECT_ID>-db-backups`）へ開発 DB のダンプを上げると、リストアテストが最新のバックアップとして扱うことがあります。

```bash
# GCS にアップロードする場合
GCS_BUCKET=<bucket> docker compose run --rm backup

# ローカルにダンプのみ（GCS 不使用）
docker compose exec db pg_dump -U toique toique | gzip > backup.sql.gz
```

Linux ホストでは、ADC のファイル（パーミッション 0600）をコンテナの `backup` ユーザー（uid 1001）が読めないことがあります。
その場合は、ファイルを所有する自分の uid で実行してください。

```bash
GCS_BUCKET=<bucket> docker compose run --rm --user "$(id -u)" backup
```

## リストア手順

1. GCS からバックアップファイルをダウンロードします。

   ```bash
   gcloud storage cp gs://<GCP_PROJECT_ID>-db-backups/<filename>.sql.gz ./
   ```

2. gzip を解凍します。

   ```bash
   gunzip <filename>.sql.gz
   ```

3. データベースにリストアします。

   ```bash
   psql -h <host> -p <port> -U <user> -d <db> -f <filename>.sql
   ```

## 失敗・起動漏れの通知

GitHub Actions の `db-backup-health-check.yml` が 1 日 1 回、`db-backup` の最新の実行と、直近 48 時間の実行を確認します。schedule の指定は 05:07 JST ですが、GitHub Actions の起動は数時間遅れることがあります。次のいずれかに当たると、固定タイトルの Issue（`[db-backup-health-check] db-backup の失敗または未実行を検出`）を作成し、すでに開いていれば追記します。Issue の作成時と追記時にリポジトリオーナーを担当者にするため、リポジトリを Watch していなくても、作成と追記が GitHub の通知の対象になります。同じ run は失敗にもなります。

| 検知するもの                                                                         | 理由コード                   |
| ------------------------------------------------------------------------------------ | ---------------------------- |
| 直近 48 時間に、失敗した、または成功を確認できない実行がある（消し直しの失敗を含む） | `failed`                     |
| 最新の実行の開始が 25 時間より古い（Cloud Scheduler が起動できなかった等）           | `stale`                      |
| 実行が 1 時間たっても完了していない（直近 48 時間）                                  | `running_too_long`           |
| 直近 48 時間で、実行の間隔が 25 時間より空いた（前日の欠落）                         | `gap`                        |
| 実行が 1 件も無い、または時刻を読めない                                              | `no_execution` / `malformed` |

- 上の表のどれにも当たらない場合だけを正常とします。完了した実行は、`Completed` が `True` で成功したタスクがあるものだけを成功とみなします。判定ロジックは `scripts/evaluate-db-backup-health.mjs` にあり、`ci.yml` で回帰テストを実行します。
- 実行に使う SA は `github-deployer` で、権限は `roles/run.admin` の範囲です。確認だけを行い、ジョブや Scheduler は変更しません。
- `stale` の閾値は、バックアップの間隔（24 時間）より長くしています。チェックの起動が遅れても、正常な状態を異常にしないためです。
- チェックの起動が約 22 時間以上遅れて、次の `db-backup` の実行が最新になっても、直近 48 時間の失敗と欠落（`failed` / `gap`）は検出します。範囲は `LOOKBACK_HOURS` で、失敗や欠落は発生から 48 時間のあいだ、毎日のチェックで検出し続けます。
- Issue は自動では close されません。`failed` / `gap` は取り直しや修正の後も上記の範囲に入るあいだ検出が続くため、原因を解消し、検出が止まってから手動で close してください（先に close すると新しい Issue が作られます）。
- Cloud Monitoring のアラートポリシーは使いません。2027-09-01 以降に課金が始まる予定で（[Google Cloud の料金ページ](https://cloud.google.com/stackdriver/pricing)）、`AGENTS.md` の方針（課金が一切発生しないこと）を確認できないためです。
- 月次リストアテストは、バックアップの有無と中身を確認するもので、ジョブの終了コードは見ません。

## 月次リストアテスト

バックアップの信頼性を担保するため、毎月 2 日に GCS から最新バックアップをダウンロードし、テスト用データベースへのリストアを自動検証しています。

### 自動実行

GitHub Actions の `restore-test.yml` ワークフローが毎月 2 日 午前 4 時 (JST) に自動実行されます。

テスト内容:

1. GCS バケットから最新の `.sql.gz` ファイルを特定し、ファイル名の日時（JST）が 26 時間以内であることを確認してダウンロード
2. gzip 整合性チェック
3. テスト用 PostgreSQL データベースへリストア（`ON_ERROR_STOP=1` で最初の SQL エラーで失敗。本番側ロールを参照する `OWNER TO` / `GRANT` / `REVOKE` は、リストア先にロールが無いため除外）
4. テーブル数・レコード数の整合性チェック

バックアップの一覧取得に失敗した場合（権限不足・バケット不在）、バックアップが 1 件も無い場合、最新のバックアップが 26 時間より古いかファイル名から日時を読めない場合は、ワークフローを失敗させます。
実行 SA (`github-deployer`) には、バケット単位で `roles/storage.objectViewer` を付与しています (`infra/main.ts`)。

### 手動実行

GitHub Actions の「Restore Test」ワークフローから `Run workflow` で手動実行できます。

ローカルで実行する場合:

```bash
# テスト用DBを起動
docker compose up -d db

# 環境変数を設定してスクリプトを実行
GCS_BUCKET=<GCP_PROJECT_ID>-db-backups \
POSTGRES_HOST=localhost \
POSTGRES_PORT=5433 \
POSTGRES_USER=toique \
POSTGRES_PASSWORD=toique \
POSTGRES_DB=toique \
bash backup/restore-test.sh
```
