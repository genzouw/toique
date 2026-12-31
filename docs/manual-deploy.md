# 手動デプロイ手順

`.github/workflows/deploy.yml` を GitHub Actions 上で実行できない場合 (billing 問題・workflow disabled 等) に、ローカルマシンから同等のデプロイを再現するための手順。

CI を経由しないため、対応するチェックや承認フローがスキップされる点に注意。実行前にローカルで `bun run --cwd backend test` `bun run --cwd frontend test` 等が緑であることを確認すること。

## 前提条件

### 必要なツール

- `gcloud` CLI (`gcloud components install`)
- `docker` (Docker Desktop もしくは互換ランタイム)
- `bun` (`.github/workflows/deploy.yml` の `setup-bun` に記載のバージョンを使用)

### 認証セットアップ (初回 or 期限切れ時のみ)

```bash
# GCP (個人アカウント or 適切な権限を持つアカウント)
gcloud auth login
gcloud auth application-default login
gcloud config set project <GCP_PROJECT_ID>

# Artifact Registry への Docker push を許可
gcloud auth configure-docker asia-northeast1-docker.pkg.dev --quiet
```

Cloudflare の API トークンは、ここでは設定しない。build で実行する依存のコードにトークンを渡さないため、[③ の「Cloudflare Pages にデプロイ」](#3-cloudflare-pages-にデプロイ)で、build の後に設定する。

### 必要な権限

ローカル実行アカウント (個人アカウント or impersonate する SA) に以下の権限が必要:

- `roles/run.admin` (Cloud Run サービス / ジョブのデプロイ)
- `roles/artifactregistry.writer` (Docker image push)
- `roles/secretmanager.secretAccessor` (Secret Manager から DATABASE_URL を取得)
- `roles/iam.serviceAccountUser` (Cloud Run の SA を起動するため)

CI 用 SA (`github-deployer@<GCP_PROJECT_ID>.iam.gserviceaccount.com`) を impersonate するなら、各 gcloud コマンドに `--impersonate-service-account=github-deployer@<GCP_PROJECT_ID>.iam.gserviceaccount.com` を付与する。

## 共通変数

リポジトリルートで実行する想定:

```bash
cd /path/to/toique
export GCP_PROJECT_ID=<GCP_PROJECT_ID>
export GCP_REGION=asia-northeast1
export ARTIFACT_REPO=toique
export CLOUD_RUN_SERVICE=toique-backend
export API_DOMAIN=<API_DOMAIN>
export SITE_ORIGIN=<SITE_ORIGIN>
export VITE_COMPANY_NAME=""
export VITE_REPRESENTATIVE_NAME=""
export VITE_CONTACT_EMAIL=""
export SHA=$(git rev-parse HEAD)
echo "Deploying SHA=$SHA"
```

`API_DOMAIN` は backend の API の独自ドメインで、`https://` と末尾の `/` を含めずに指定する。値は GitHub Actions Variables の `API_DOMAIN` に合わせる。未設定の場合は、`.github/workflows/deploy.yml` の `env.API_DOMAIN` の既定値を使う。

`SITE_ORIGIN` は公開サイトのオリジンで、`https://` を含め、末尾の `/` は含めずに指定する。値は GitHub Actions Variables の `SITE_ORIGIN` に合わせる。未設定の場合は、`.github/workflows/deploy.yml` の `env.SITE_ORIGIN` の既定値を使う。

特商法表記の事業者情報 (`VITE_COMPANY_NAME`・`VITE_REPRESENTATIVE_NAME`・`VITE_CONTACT_EMAIL`) は、GitHub Actions Variables の同名の値に合わせる。上の例の `""` の中に値を入れてから実行する。

続けて次のコマンドを実行し、`OK` が出力されることを確認してから ① に進む。事業者情報の不備が ③ の build で初めて見つかると、Backend だけが新しい版になり、Frontend は古い版のまま残る。そのため `deploy.yml` と同じく、Backend のデプロイより前に検査する。

```bash
(
  for v in VITE_COMPANY_NAME VITE_REPRESENTATIVE_NAME VITE_CONTACT_EMAIL; do
    printenv "$v" | grep -q '[^[:space:]]' || { echo "NG: $v が未設定です" >&2; exit 1; }
  done
  echo OK
)
```

## ① Backend: Docker build → push → Cloud Run デプロイ

### 1. backend image build & push

`backend/Dockerfile` の `production` ステージをビルドして Artifact Registry に push する。

```bash
export BACKEND_IMAGE=$GCP_REGION-docker.pkg.dev/$GCP_PROJECT_ID/$ARTIFACT_REPO/backend:$SHA

docker buildx build \
  --platform linux/amd64 \
  --file backend/Dockerfile \
  --target production \
  --tag "$BACKEND_IMAGE" \
  --push \
  --provenance=false \
  .
```

> ⚠️ Cloud Run は linux/amd64 が必須。Apple Silicon でビルドするので `--platform linux/amd64` は必須。

### 2. DB マイグレーション

Secret Manager から `DATABASE_URL` を取得し、`drizzle-kit migrate` を実行する。

```bash
export DATABASE_URL="$(gcloud secrets versions access latest --secret=DATABASE_URL --project=$GCP_PROJECT_ID)"

(cd backend && bun install --frozen-lockfile && bunx drizzle-kit migrate)

unset DATABASE_URL
```

心配なら `bunx drizzle-kit check` で整合性チェックしてから `migrate` するのが安全。

#### 大規模テーブルへのインデックス追加が含まれる場合

`drizzle-kit migrate` は 1 トランザクション内で SQL を実行するため、`CREATE INDEX CONCURRENTLY` を SQL に直接書くことはできない（PostgreSQL の制約）。
代わりに以下のフローで、**本番 DB に CONCURRENTLY で先行手動適用**してから `drizzle-kit migrate` を実行する。

```bash
export DATABASE_URL="$(gcloud secrets versions access latest --secret=DATABASE_URL --project=$GCP_PROJECT_ID)"

# 1) 対象インデックスを CONCURRENTLY で先行作成（autocommit セッションで実行）
psql "$DATABASE_URL" -c \
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS "INDEX_NAME" ON "TABLE_NAME" ("COLUMN_NAME");'

# 2) drizzle-kit migrate では IF NOT EXISTS により作成が skip される (テーブルの SHARE ロックは取るため、書き込み中のトランザクションがあれば待つ)
(cd backend && bun install --frozen-lockfile && bunx drizzle-kit migrate)

unset DATABASE_URL
```

詳細と運用ルールは `docs/migrations.md` を参照。

### 3. Cloud Run へデプロイ

環境変数にカンマを含む値 (`CORS_ORIGIN`) があるため、`--env-vars-file` (YAML) を使うのが安全。`BETTER_AUTH_URL` には、`deploy.yml` と同じく API の独自ドメインを設定する。Cloud Run の URL (`*.run.app`) は指定しない。`--env-vars-file` は環境変数を置き換えるため、`DOGFOODING_EMAILS` も省かずに指定する（GitHub Actions Secrets に設定していない場合は `""` にする）。

```bash
cat > /tmp/cloud-run-env.yaml <<'EOF'
NODE_ENV: "production"
CORS_ORIGIN: "https://<PUBLIC_APP_ORIGIN>,https://<CLOUDFLARE_PAGES_URL>"
STRIPE_PRO_PRICE_ID: "<STRIPE_PRO_PRICE_ID>"
MAIL_DRIVER: "resend"
MAIL_FROM: "Toique <MAIL_FROM_ADDRESS>"
CONTACT_FROM: "Toique <MAIL_FROM_ADDRESS>"
OPERATOR_EMAILS: "<OPERATOR_EMAIL>"
ADMIN_USERNAME: "admin"
DOGFOODING_EMAILS: "<DOGFOODING_EMAILS>"
BETTER_AUTH_URL: "https://<API_DOMAIN>"
EOF

gcloud run deploy "$CLOUD_RUN_SERVICE" \
  --region="$GCP_REGION" \
  --project="$GCP_PROJECT_ID" \
  --image="$BACKEND_IMAGE" \
  --min-instances=0 \
  --max-instances=3 \
  --concurrency=80 \
  --cpu=1 \
  --memory=512Mi \
  --allow-unauthenticated \
  --port=8080 \
  --env-vars-file=/tmp/cloud-run-env.yaml \
  --set-secrets="DATABASE_URL=DATABASE_URL:latest,BETTER_AUTH_SECRET=BETTER_AUTH_SECRET:latest,STRIPE_SECRET_KEY=STRIPE_SECRET_KEY:latest,STRIPE_WEBHOOK_SECRET=STRIPE_WEBHOOK_SECRET:latest,RESEND_API_KEY=RESEND_API_KEY:latest,ADMIN_PASSWORD=ADMIN_PASSWORD:latest"

rm /tmp/cloud-run-env.yaml
```

### 4. トラフィックを切り替える

`deploy.yml` は `--no-traffic` でデプロイし、検査したリビジョンを名前で指定して切り替えるため、CI でのデプロイの後は、最新のリビジョンへ自動ではトラフィックが流れない。最後に、最新のリビジョンへ切り替える。手動デプロイでは、CI が公開前に行う応答の検査は実行されない。

```bash
gcloud run services update-traffic "$CLOUD_RUN_SERVICE" \
  --region="$GCP_REGION" \
  --project="$GCP_PROJECT_ID" \
  --to-latest
```

トラフィックがリビジョン名で固定されている間は、`gcloud run services update` で設定だけを変えても、公開中のリビジョンには反映されない。反映するには、上の `update-traffic` のコマンドで切り替える。

ただし、次の場合は、設定を変えただけのリビジョンへ切り替えない。そのリビジョンは最後にデプロイしたイメージを引き継ぐため、問題のある版が公開される。

- 直前の Deploy が公開前の検査で失敗している場合は、先に原因を直して、Deploy を成功させる。
- ロールバックでトラフィックを旧リビジョンに固定している場合は、`gcloud run services update` に `--image=<戻り先のイメージ>` を付けて設定を変えてから切り替える。戻り先のイメージは、[ロールバック](#ロールバック)で確認する `status.imageDigest` の値である。

## ② Backup Job のデプロイ

`backup/Dockerfile` をビルドして Cloud Run Job (`db-backup`) を更新する。

```bash
export BACKUP_IMAGE=$GCP_REGION-docker.pkg.dev/$GCP_PROJECT_ID/$ARTIFACT_REPO/backup:$SHA

docker buildx build \
  --platform linux/amd64 \
  --file backup/Dockerfile \
  --tag "$BACKUP_IMAGE" \
  --push \
  --provenance=false \
  ./backup

gcloud run jobs deploy db-backup \
  --region="$GCP_REGION" \
  --project="$GCP_PROJECT_ID" \
  --image="$BACKUP_IMAGE"
```

## ③ Frontend: build → Cloudflare Pages デプロイ

### 1. CSP の `connect-src` が API のオリジンを許可していることを確認

`frontend/public/_headers` の `connect-src` に `https://$API_DOMAIN` が無いと、ブラウザが API 呼び出しをブロックする。次のコマンドが `OK` を出力することを確認してから build する。

```bash
grep -oE 'connect-src [^;]*' frontend/public/_headers \
  | tr ' ' '\n' \
  | grep -qxF "https://${API_DOMAIN:?}" && echo OK || echo "NG: connect-src に API のオリジンがありません"
```

`NG` の場合は、`API_DOMAIN` の値を見直す。ドメインを変更した場合は、`_headers` の `connect-src` も書き換える ([`docs/fork-setup.md`](fork-setup.md) の「手動編集が必要なアセット」を参照)。

### 2. build

`CLOUDFLARE_API_TOKEN` を設定していないシェルで実行する。`build` は型を検査しないため、先に `typecheck` を実行する。`typecheck` は backend のルート定義から API の型を生成するので、backend の依存も要る。

特商法表記の事業者情報には、[共通変数](#共通変数)で `export` した値を使う。新しいシェルで ③ を実行する場合は、先に共通変数の `export` をやり直す。

次のコマンドは、事業者情報の 3 変数のいずれかが未設定か空白だけの場合、build の前に `NG` を出力して止まる。`NG` が出たときは、次の「3. Cloudflare Pages にデプロイ」へ進まない。① の実行後にここで止まった場合は、値を設定して ③ の build をやり直す。① の Backend を再デプロイする必要はない。

```bash
(
  for v in VITE_COMPANY_NAME VITE_REPRESENTATIVE_NAME VITE_CONTACT_EMAIL; do
    printenv "$v" | grep -q '[^[:space:]]' || { echo "NG: $v が未設定です" >&2; exit 1; }
  done
  (cd backend && bun install --frozen-lockfile) &&
    cd frontend &&
    bun install --frozen-lockfile &&
    bun run typecheck &&
    VITE_API_URL="https://${API_DOMAIN:?}" \
      VITE_SITE_ORIGIN="${SITE_ORIGIN:?}" \
      VITE_GA_TRACKING_ID="${VITE_GA_TRACKING_ID:-}" \
      VITE_COMPANY_NAME="$VITE_COMPANY_NAME" \
      VITE_REPRESENTATIVE_NAME="$VITE_REPRESENTATIVE_NAME" \
      VITE_CONTACT_EMAIL="$VITE_CONTACT_EMAIL" \
      bun run build
)
```

`VITE_GA_TRACKING_ID` は GA トラッキング ID。CI では `vars.VITE_GA_TRACKING_ID` から取っている。必要なら手元の値を `export VITE_GA_TRACKING_ID=...` で渡す (不要なら空でも build は通る)。

### 3. Cloudflare Pages にデプロイ

`wrangler` は、CI と同じく `frontend/deploy/` の依存 (`frontend/deploy/bun.lock`) から実行する。`frontend/` で実行すると、build 用の依存と同じ `node_modules` にある `wrangler` にトークンを渡すことになる。

まず `frontend/deploy/` に依存を入れ、build の成果物と `functions/` を複製する。`wrangler pages deploy` は、実行ディレクトリの `functions/` だけを Pages Functions としてアップロードする。

```bash
(cd frontend/deploy && \
  bun install --frozen-lockfile && \
  rm -rf dist functions && \
  cp -R ../dist dist && \
  cp -R ../functions functions)
```

次に、トークンを設定してデプロイする。トークンは `https://dash.cloudflare.com/profile/api-tokens` で、Pages:Edit 権限を付けて発行する。

```bash
export CLOUDFLARE_API_TOKEN="..."
export CLOUDFLARE_ACCOUNT_ID="..."

(cd frontend/deploy && \
  bun run wrangler pages deploy dist \
    --project-name=<CLOUDFLARE_PAGES_PROJECT_NAME> \
    --commit-dirty=true \
    --commit-hash="$SHA" \
    --commit-message="Manual deploy $SHA")

unset CLOUDFLARE_API_TOKEN
```

## 実行順序の推奨

```text
① backend デプロイ
  ↓
③ frontend デプロイ (① の成功後に実行)

② backup ジョブデプロイ (① と並行実行可)
```

backend のデプロイが成功してから frontend をデプロイするのが CI と同じフロー。

## ロールバック

backend が壊れた場合、即時切り戻しは以下の順で行う。Artifact Registry のクリーンアップポリシーは、イメージごとの最新 3 件を除き、7 日を過ぎた版を削除する。そのため、トラフィックを戻す前に、戻り先のリビジョンのイメージが残っていることを確認する。

下のリビジョン一覧には、公開前の検査に落ちたリビジョンも並ぶ。戻り先は、公開したことのあるリビジョンから選ぶ。名前が `-gha-<run ID>-<試行回数>` で終わるリビジョンは、次のコマンドが `success` を出力すれば、その実行で公開されている。この形でない名前のリビジョンは、手動デプロイか、公開前の検査を導入する前の CI で作られたもので、このコマンドでは確かめられない。

```bash
gh run view <run ID> --attempt <試行回数> --json jobs \
  --jq '.jobs[] | select(.name == "Backend (Cloud Run)") | .steps[] | select(.name == "Route traffic to the verified revision") | .conclusion'
```

```bash
# 直近のリビジョン一覧
gcloud run revisions list \
  --service="$CLOUD_RUN_SERVICE" \
  --region="$GCP_REGION" \
  --project="$GCP_PROJECT_ID"

# 戻り先のリビジョンのイメージが残っていることを確認する
IMAGE="$(gcloud run revisions describe <旧リビジョン名> \
  --region="$GCP_REGION" --project="$GCP_PROJECT_ID" \
  --format='value(status.imageDigest)')"
gcloud artifacts docker images describe "$IMAGE"
```

`deploy.yml` はデプロイのたびに新しいリビジョンへトラフィックを切り替える。戻す前にデプロイのワークフローを止めないと、原因を直す前に別の変更が main に入ったとき、不具合のある版が再び公開される。

```bash
gh workflow disable deploy.yml
```

止める前に始まった Deploy の実行が残っている場合は、完了を待つか取り消してから、トラフィックを戻す。

イメージが残っていない場合は、[`infra/README.md` の「古い版を再ビルドして戻す手順」](../infra/README.md#artifact-registry-クリーンアップポリシー初回適用時の注意)を使う。この場合もワークフローは止めたままにして、revert を main にマージした後に、この節の末尾の手順で再開する。残っている場合は、トラフィックを戻す。

```bash
# 100% トラフィックを旧リビジョンへ戻す
gcloud run services update-traffic "$CLOUD_RUN_SERVICE" \
  --to-revisions=<旧リビジョン名>=100 \
  --region="$GCP_REGION" \
  --project="$GCP_PROJECT_ID"
```

`deploy.yml` はリビジョンに `candidate` タグを付ける。タグ付き URL は、トラフィックが 0% のリビジョンにも認証なしで届き、本番の DB と Secret に接続する。不具合のある版を直接呼び出せないように、タグを外す。

```bash
gcloud run services update-traffic "$CLOUD_RUN_SERVICE" \
  --region="$GCP_REGION" \
  --project="$GCP_PROJECT_ID" \
  --remove-tags=candidate
```

公開前の検査に落ちた版にもタグは残り、次のデプロイでタグが移るまで呼び出せる。調査に URL を使い終えたら、同じコマンドで外す。

原因を直した変更を main にマージするまでは、ワークフローを止めたままにする。先に再開すると、停止中に main へ入った未修正のコミットの CI が再開後に成功した場合に、そのコミットがデプロイされる。修正をマージした後に再開し、main の最新コミットの CI を再実行する。停止中に完了した CI は Deploy を起動しないため、再実行が必要になる。CI がまだ実行中の場合は、再実行せずに完了を待つ。

```bash
gh workflow enable deploy.yml

gh run list --workflow=ci.yml --branch=main --event=push --limit=1
gh run rerun <上で表示された run の ID>
```

frontend は Cloudflare Pages の「Deployments」画面から「Rollback」ボタンで戻せる (CLI からも `wrangler pages deployment` 経由で可能)。

## トラブルシューティング

| 症状                                                                   | 確認ポイント                                                                                 |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `denied: Permission ... artifactregistry.repositories.uploadArtifacts` | `gcloud auth configure-docker` を実行済みか / SA に `roles/artifactregistry.writer` があるか |
| `exec format error` (Cloud Run 起動失敗)                               | `docker buildx build` に `--platform linux/amd64` を渡したか                                 |
| `Secret Manager` 404                                                   | `gcloud secrets list --project=<GCP_PROJECT_ID>` で対象シークレットが存在するか確認          |
| `drizzle-kit: command not found`                                       | `cd backend && bun install` で devDependencies が入っているか                                |
| Cloudflare Pages デプロイ後に CSP 違反                                 | `frontend/public/_headers` の `connect-src` に `https://$API_DOMAIN` があるか                |

## 参考

- `.github/workflows/deploy.yml` — 本ドキュメントの元になる CI 定義
- `backend/Dockerfile` — production ステージのビルド構成
- `frontend/Dockerfile` — フロントは Cloudflare Pages 配信のため CI/local 専用
- `docs/csp-inventory.md` — CSP 設定とデプロイ後の確認手順
