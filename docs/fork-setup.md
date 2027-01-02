# フォーク後セットアップガイド

本リポジトリを fork して自分の環境で動かすために必要な設定をまとめる。本リポジトリは GCP (Cloud Run / Artifact Registry / Cloud Run Jobs / Cloud Scheduler / Secret Manager) と Cloudflare Pages、Stripe、Resend を利用する。

## 1. 必須 Repository Variables

`Settings → Secrets and variables → Actions → Variables` に以下を設定する。`.github/workflows/deploy.yml` および `restore-test.yml` の preflight validation が空文字を検知して fail fast する。

### インフラ系 (deploy.yml / restore-test.yml で必須)

| 名前                  | 用途                                                 | 例                                                        |
| --------------------- | ---------------------------------------------------- | --------------------------------------------------------- |
| `GCP_PROJECT_ID`      | Cloud Run / Artifact Registry の GCP プロジェクト ID | `my-project-prod`                                         |
| `GCP_PROJECT_NUMBER`  | Workload Identity Federation の対象プロジェクト番号  | `123456789012`                                            |
| `GCP_SERVICE_ACCOUNT` | デプロイ用 SA の email                               | `github-deployer@my-project-prod.iam.gserviceaccount.com` |
| `GCP_REGION`          | Cloud Run / Artifact Registry のリージョン (任意)    | `asia-northeast1` (デフォルト)                            |

### アプリケーション値 (必須)

| 名前                       | 用途                                                                                  | 例                                             |
| -------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `CORS_ORIGIN`              | バックエンド CORS 許可オリジン (カンマ区切り可)                                       | `https://example.com,https://my-app.pages.dev` |
| `STRIPE_PRO_PRICE_ID`      | Stripe Pro プラン価格 ID                                                              | `price_xxxxxxxxxxxx`                           |
| `MAIL_FROM`                | 認証メールの送信元                                                                    | `App <noreply@example.com>`                    |
| `CONTACT_FROM`             | お問い合わせメールの送信元                                                            | `App <noreply@example.com>`                    |
| `VITE_COMPANY_NAME`        | 特商法表記の事業者名。未設定だと Deploy が Backend のデプロイ前に失敗する             | `株式会社サンプル`                             |
| `VITE_REPRESENTATIVE_NAME` | 特商法表記の代表者名。未設定だと Deploy が Backend のデプロイ前に失敗する             | `山田 太郎`                                    |
| `VITE_CONTACT_EMAIL`       | 特商法表記の連絡先メールアドレス。未設定だと Deploy が Backend のデプロイ前に失敗する | `contact@example.jp`                           |

`CORS_ORIGIN` の各要素は、Cloudflare Pages で配信するフロントエンドのオリジンに限る。
デプロイ後の smoke-test が、各要素の `/` を取得して CSP の `connect-src` を検査するためである。
フロントエンド以外のオリジン（CSP を返さない検証用ドメインなど）を加えると、Deploy の smoke-test と、3 時間おきの定期実行（`production-smoke.yml`）が失敗する。

`OPERATOR_EMAILS` と `ADMIN_USERNAME` は Secrets 側で管理する (個人情報・管理 UI 識別子のため。下記の Section 2 参照)。

### 任意 (フォールバック値あり)

| 名前                   | デフォルト                   |
| ---------------------- | ---------------------------- |
| `CLOUD_RUN_SERVICE`    | `toique-backend`             |
| `ARTIFACT_REPO`        | `toique`                     |
| `CLOUD_RUN_JOB_BACKUP` | `db-backup`                  |
| `CF_PAGES_PROJECT`     | `toique`                     |
| `VITE_GA_TRACKING_ID`  | (空。GA タグを埋め込まない)  |
| `SITE_ORIGIN`          | `https://toique.genzouw.com` |

### restore-test 用 (任意・上書き可)

| 名前         | デフォルト                     |
| ------------ | ------------------------------ |
| `GCS_BUCKET` | `${GCP_PROJECT_ID}-db-backups` |

## 2. Repository Secrets

`Settings → Secrets and variables → Actions → Secrets` に以下を設定する。

### 2-1. 必須 Secrets

| 名前                    | 用途                                        |
| ----------------------- | ------------------------------------------- |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare アカウント ID                    |
| `OPERATOR_EMAILS`       | 問い合わせの通知メールの宛先 (カンマ区切り) |
| `ADMIN_USERNAME`        | 管理 UI のベーシック認証ユーザー名          |

`CLOUDFLARE_API_TOKEN` は Repository Secrets に置かず、次の手順で `production` Environment に置く。Repository Secrets に置くと、`main` 以外のブランチに置いたワークフローからも読める。

1. `Settings → Environments` で `production` を作成する
2. `Deployment branches and tags` を `Selected branches and tags` にし、`main` だけを許可する
3. `Environment secrets` に `CLOUDFLARE_API_TOKEN`（Cloudflare Pages デプロイ用 API トークン。`Pages:Edit` 権限）を登録する

### 2-2. 任意 Secrets

未設定でもデプロイは成立する。設定すると追加機能が有効化される。

| 名前                | 用途                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `DOGFOODING_EMAILS` | Stripe 課金なしで Pro 相当として扱う dogfooding 用 email (カンマ区切り)。未設定だと機能無効化 |

`OPERATOR_EMAILS` / `ADMIN_USERNAME` / `DOGFOODING_EMAILS` を Secrets として扱う理由:

- `OPERATOR_EMAILS`: 個人 Gmail アドレス等が含まれることが多く、CI ログ等への意図せぬ漏出リスクを最小化するため
- `ADMIN_USERNAME`: 管理 UI のベーシック認証情報の一部。攻撃面を狭めるため `ADMIN_PASSWORD` (Secret Manager) と対応する形で隠蔽
- `DOGFOODING_EMAILS`: 課金スキップを意味する email リスト。漏れると「この email を乗っ取れば Pro 機能が無料で使える」というシグナルになるため、攻撃標的化を避ける目的で Secrets で管理。未設定なら dogfooding 機能は無効化される (空集合扱い)

## 3. Google Cloud 側のセットアップ

### 3-1. プロジェクトと API の有効化

```bash
gcloud projects create $GCP_PROJECT_ID
gcloud config set project $GCP_PROJECT_ID

gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  cloudscheduler.googleapis.com \
  cloudbuild.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com
```

### 3-2. Artifact Registry リポジトリ作成とクリーンアップポリシーの設定

```bash
# リポジトリの作成
gcloud artifacts repositories create $ARTIFACT_REPO \
  --location=$GCP_REGION \
  --repository-format=docker

# コスト削減のためのクリーンアップポリシー（自動削除ルール）の設定
# イメージごとに最新3件を保持し、タグなしイメージや7日以上経過した古いイメージを自動で削除します。
#
# `infra/gcp-cleanup-policy.json` は CDKTF (`infra/main.ts`) 側でも読み込んで利用する
# Single Source of Truth (SSOT)。ポリシーを変更するときは JSON を編集すれば gcloud 経由と
# CDKTF 経由の両方に自動で反映される。
gcloud artifacts repositories set-cleanup-policies $ARTIFACT_REPO \
  --location=$GCP_REGION \
  --policy=infra/gcp-cleanup-policy.json
```

### 3-3. Workload Identity Federation + デプロイ用 SA (推奨: CDKTF 経由)

WIF Pool / Provider / `github-deployer` SA / SA への IAM 設定 / WIF→SA binding は `infra/main.ts` で IaC 化されている。詳細手順は `infra/README.md` を参照。

先に [3-5](#3-5-secret-manager-本番値) のシークレットを作成する。`infra/main.ts` は backend 用 SA にシークレットの読み取り権限を付けるため、シークレットが無いと `./bin/cdktf deploy` が失敗する。

```bash
cd infra
npm ci
export GCP_PROJECT_ID=...
export GCP_PROJECT_NUMBER=...
export GITHUB_REPOSITORY=owner/repo   # 自分のリポジトリの owner/repo に置き換える
export TF_STATE_BUCKET=...
./bin/cdktf deploy
```

`attribute_condition` は `assertion.repository == '<owner>/<repo>' && assertion.ref == 'refs/heads/main'` で厳格化済み。GitHub Actions は workflow ごとに OIDC token を常に発行するが、Google STS への token 交換時にこの条件で評価され、同オーナー他リポ・他ブランチ・PR・タグからの token は **GCP 側で拒否される** (= GCP 認証に失敗する)。

#### gcloud で手動構築する場合（CDKTF を使わない初回 quick start）

```bash
# 1. Pool
gcloud iam workload-identity-pools create github-pool \
  --location=global --display-name="GitHub Actions Pool"

# 2. Provider（厳格な attribute_condition）
gcloud iam workload-identity-pools providers create-oidc github-provider \
  --location=global \
  --workload-identity-pool=github-pool \
  --display-name="GitHub Actions OIDC" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository == '<YOUR_GITHUB_USERNAME>/<YOUR_REPO_NAME>' && assertion.ref == 'refs/heads/main'"

# 3. デプロイ用 SA
gcloud iam service-accounts create github-deployer \
  --display-name="GitHub Actions Deployer"

DEPLOYER_SA="github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com"

# 4. SA への role 付与（PoLP: roles/iam.serviceAccountUser は Project-wide には付与しない）
for role in roles/run.admin \
            roles/artifactregistry.writer \
            roles/secretmanager.secretAccessor; do
  gcloud projects add-iam-policy-binding $GCP_PROJECT_ID \
    --member="serviceAccount:$DEPLOYER_SA" --role="$role"
done

# 4-b. runtime SA への SA User 権限を個別 binding で付与
# Cloud Run service の runtime はデフォルト Compute SA
gcloud iam service-accounts add-iam-policy-binding \
  $GCP_PROJECT_NUMBER-compute@developer.gserviceaccount.com \
  --member="serviceAccount:$DEPLOYER_SA" \
  --role=roles/iam.serviceAccountUser
# db-backup Cloud Run Job の runtime は backup-job SA
gcloud iam service-accounts add-iam-policy-binding \
  backup-job@$GCP_PROJECT_ID.iam.gserviceaccount.com \
  --member="serviceAccount:$DEPLOYER_SA" \
  --role=roles/iam.serviceAccountUser

# 5. WIF → SA binding（principal:// subject で repo + main branch に限定する多層防御）
gcloud iam service-accounts add-iam-policy-binding $DEPLOYER_SA \
  --member="principal://iam.googleapis.com/projects/$GCP_PROJECT_NUMBER/locations/global/workloadIdentityPools/github-pool/subject/repo:<YOUR_GITHUB_USERNAME>/<YOUR_REPO_NAME>:ref:refs/heads/main" \
  --role="roles/iam.workloadIdentityUser"
```

手動構築した場合も後から CDKTF 管理下に取り込める。`infra/README.md` の「既存リソースの取り込み」節を参照。

### 3-5. Secret Manager (本番値)

`deploy.yml` の `deploy-cloudrun` の `secrets` 入力で参照するシークレットを Secret Manager に作成する:

```bash
for secret in DATABASE_URL BETTER_AUTH_SECRET STRIPE_SECRET_KEY \
              STRIPE_WEBHOOK_SECRET RESEND_API_KEY ADMIN_PASSWORD; do
  echo -n "<VALUE>" | gcloud secrets create "$secret" --data-file=-
done
```

それぞれの値は本番運用で個別に発行する (DB URL、Better Auth セッション秘密鍵、Stripe 鍵、Resend API キー、管理ユーザーのパスワード)。

### 3-6. Cloud Run サービスの初回作成

`deploy.yml` は `--no-traffic` でデプロイする。サービスがまだ無い状態では、このオプションを使えない。初回だけは [`docs/manual-deploy.md`](manual-deploy.md) の Backend の手順で、手動でデプロイしてサービスを作る。

サービス名（`CLOUD_RUN_SERVICE`）は 37 文字以内にする。`deploy.yml` はタグ `candidate` を付けてデプロイする。タグとサービス名の合計が 46 文字を超えると、デプロイに失敗する。サービス名は作成後に変更できない。

## 4. Cloudflare 側のセットアップ

1. Cloudflare Pages で新規プロジェクトを作成 (プロジェクト名は `CF_PAGES_PROJECT` Variables と一致させる)
2. `https://dash.cloudflare.com/profile/api-tokens` で `Pages:Edit` 権限のトークンを発行し、`production` Environment の `CLOUDFLARE_API_TOKEN` に設定 (手順は 2-1)
3. アカウント ID を `CLOUDFLARE_ACCOUNT_ID` Secrets に設定
4. (任意) custom domain を Pages プロジェクトに紐付け、`frontend/public/_redirects` のコメントを参考に `*.pages.dev` → custom domain の 301 を設定 (SEO duplicate content 対策)

## 5. Stripe 側のセットアップ

1. Stripe ダッシュボードで Product と Price を作成し、Pro プランの Price ID を取得 → `STRIPE_PRO_PRICE_ID` Variables に設定
2. Webhook エンドポイント (`https://<backend>/webhooks/stripe`) を作成し、Signing Secret を `STRIPE_WEBHOOK_SECRET` Secret Manager に保存。購読するイベントは次の 3 つ
   - `checkout.session.completed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
3. Secret key を `STRIPE_SECRET_KEY` Secret Manager に保存。制限付きキーを使う場合は、次の権限を付ける。Subscriptions の読み取り権限が無いと、Pro プランの申し込みと、`active` と `unpaid` の Webhook が 500 になる
   - Subscriptions: 読み取り
   - Customers: 書き込み
   - Checkout Sessions: 書き込み
   - Customer portal: 書き込み
4. Stripe ダッシュボードの [Billing > Revenue recovery > Retries](https://dashboard.stripe.com/revenue_recovery/retries) で、支払いの再試行がすべて失敗した後のサブスクリプションの扱いを「サブスクリプションをキャンセル」にする。本リポジトリの本番もこの設定にしている。再試行が尽きると `customer.subscription.deleted` で `free` に戻り、契約の ID も消える。Pro に戻るには、改めて契約する
   - 「サブスクリプションを期日経過のままにする」は選ばない。未払いのテナントが Pro プランのまま残る
   - 「サブスクリプションを未払いとしてマーク」は未検証のため非対応とする。`unpaid` で `free` に戻し、`active` で `pro` に戻す処理はあるが、請求期間をまたいで `unpaid` が続いた場合に、カスタマーポータルでの支払いだけで `active` に戻るかを確認していない
5. Stripe ダッシュボードの [Settings > Billing > Customer portal](https://dashboard.stripe.com/settings/billing/portal) で、live mode のポータルの設定を保存する。ポータルの設定は live mode とテスト環境で別々に持つため、テスト環境で保存しただけでは本番の「サブスクリプション管理」が使えない（[Stripe のドキュメント](https://docs.stripe.com/customer-management/integrate-customer-portal)）。「顧客による決済手段の更新を許可」と「顧客による請求書と領収書の表示およびダウンロードを許可」は有効にしておく
6. Stripe ダッシュボードの [Checkout と Payment Links の設定](https://dashboard.stripe.com/settings/checkout#subscriptions) で、顧客のサブスクリプションを 1 つに制限する設定を有効にし、転送先に自社サイトの `https://<フロントエンドのドメイン>/dashboard` を指定する（[Stripe のドキュメント](https://docs.stripe.com/payments/checkout/limit-subscriptions)）。二重契約はバックエンドが申し込みのたびに防ぐため、この設定はその備えである。テスト環境で動作を確かめてから、live mode で設定する
   - 同じ Stripe アカウントで別のサービスのサブスクリプションを売っている場合は有効にしない。Stripe のドキュメントに、対象の商品を限定する方法の記載が無い
   - それでも二重契約ができると、バックエンドが `[stripe-webhook] duplicate subscription` をエラーログに残す（[通知の受け取り方](error-notification.md)）。Stripe で 2 つの契約を確かめ、次のとおり片方を解約する
     - 解約の前に、DB の `tenants.stripe_subscription_id` を確認する。原則として、保存されている契約を残し、もう片方を解約して、必要なら返金する。通知の後に完了イベントが再送されると保存先が入れ替わるため、ログの `previousSubscriptionId` が保存されていない方とは限らない
     - 保存されている方を解約する場合（保存されていない方だけが `active` のときなど）は、解約の前に、`stripe_subscription_id` を残す契約の ID に、`plan` を `pro` に書き換える。先に解約すると、テナントは `free` に戻って契約の ID も消えるため、残す契約の `customer.subscription.updated` では `pro` に戻らない
     - 対応を終えたら、Error Reporting のグループを[解決済みにする](error-notification.md#通知が届いた後は対応を終えたグループを解決済みにする)。この対応はデプロイが要らない。グループはテナントをまたいで共通のため、未解決のままにすると次の二重契約が通知されない
     - `[stripe-webhook] duplicate subscription check failed` が通知されたら、ログの `previousSubscriptionId` の契約を Stripe で確かめる。Webhook は成功を返すため、再送による再確認は無い。契約が終了（`canceled` か `incomplete_expired`）していなければ、上と同じく対応する。確認を終えたら、こちらのグループも解決済みにする

## 6. フロントエンド env (build 時に必要)

`frontend/.env.example` を参照し、`.env.local` (gitignore 対象) に値を埋めて開発する。CI/CD では `deploy.yml` が下表の GitHub Actions Variables をビルドに渡す。

| Vite env                   | GitHub Actions Variables                                | 用途                                                  |
| -------------------------- | ------------------------------------------------------- | ----------------------------------------------------- |
| `VITE_SITE_ORIGIN`         | `SITE_ORIGIN` (未設定なら `https://toique.genzouw.com`) | canonical / OGP / sitemap に使うサイトオリジン        |
| `VITE_COMPANY_NAME`        | `VITE_COMPANY_NAME`                                     | 特商法表記の販売事業者名                              |
| `VITE_REPRESENTATIVE_NAME` | `VITE_REPRESENTATIVE_NAME`                              | 特商法表記の運営統括責任者                            |
| `VITE_CONTACT_EMAIL`       | `VITE_CONTACT_EMAIL`                                    | 特商法表記のメールアドレス                            |
| `VITE_API_URL`             | `API_DOMAIN` から組み立てる                             | バックエンドの URL (`https://${API_DOMAIN}`)          |
| `VITE_GA_TRACKING_ID`      | `VITE_GA_TRACKING_ID`                                   | Google Analytics トラッキング ID (空なら埋め込まない) |

## 7. 手動編集が必要なアセット

以下のアセットは build 時に動的置換されないため、フォーク時に手動で編集する必要がある:

- `frontend/public/ogp.svg` / `ogp.png`: OGP 画像。配信するのは `ogp.png` で、`ogp.svg` はその原本。サービス名やキャッチコピーを変えるときは SVG を編集し、`rsvg-convert -w 1200 -h 630 ogp.svg -o ogp.png` で PNG を作り直す。画像にドメイン名は入れていないため、ドメインの書き換えは不要。
- `frontend/public/_headers`: CSP の `connect-src` に API のオリジン `https://api.toique.genzouw.com` を直書きしている。`API_DOMAIN` を変えたら、この値も `https://<API_DOMAIN>` に書き換える。書き換えないと、本番の API 呼び出しが CSP でブロックされ、デプロイ後の smoke-test も失敗する。
- `.github/workflows/ci.yml`: `frontend-e2e` ジョブの `VITE_API_URL` に API のオリジン `https://api.toique.genzouw.com` を直書きしている。`_headers` の `connect-src` と同じ値に書き換える。食い違うと E2E が CSP 違反で失敗し、CI の成功を条件とするデプロイも実行されない。

## 8. CDKTF (infra) 実行

```bash
# 必要な env を export
export GCP_PROJECT_ID=my-project-prod
export GCP_PROJECT_NUMBER=123456789012
export GCP_REGION=asia-northeast1
export GITHUB_REPOSITORY=owner/repo   # 自分のリポジトリの owner/repo に置き換える
export TF_STATE_BUCKET=my-terraform-state-bucket

cd infra
npm ci
./bin/cdktf synth
./bin/cdktf deploy
```

`GCP_PROJECT_ID` が未 export だと `infra/main.ts` のフォールバック値 (`example-project-id`) が使われ、Terraform plan 時にダミー値で進行するため、必ず実値を渡してから synth する。

## 9. デプロイの流れ

1. main ブランチへ push (CI 経由)
2. `.github/workflows/ci.yml` が成功（`main` への push では、変更したパスに関係なく backend / frontend / E2E / マイグレーションの検査をすべて実行する）
3. `.github/workflows/deploy.yml` が `workflow_run` で起動。CI が `push` で成功し、そのコミットが `main` の最新と一致するときだけデプロイする（一致しなければスキップする）。実行中のデプロイは取り消さず、次のデプロイは終了を待つ
4. 各 deploy ジョブの先頭で preflight validation 実行 (Variables 未設定で fail fast)
5. backend と backup を並行してデプロイし、backend の成功後に frontend をデプロイする。backend は新しいリビジョンをトラフィック 0% でデプロイし、タグ付き URL で `/health`・`/api/auth/get-session`・CORS preflight を検査してから切り替える（検査に落ちると、直前のリビジョンが公開されたままになる）
6. smoke-test ジョブが本番の `/health`・CORS preflight・CSP の `connect-src`・特商法表記のプレースホルダ残り・CSP 違反レポートの受信口（`/api/csp-report` への `text/plain` の `POST` に `415`）を検査（失敗しても本番は元に戻らない）。同じ検査は `production-smoke.yml` が 3 時間おきにも実行する

CI 経由が使えない場合は `docs/manual-deploy.md` のローカル手動デプロイ手順を参照。

本番のエラーをメールで受け取る設定は、[`docs/error-notification.md`](error-notification.md) を参照。
