# infra/

CDK Terrain (cdktn, TypeScript) で書かれた GCP インフラ定義。CDK Terrain は、アーカイブされた CDKTF のコミュニティ fork です。ラッパー `./bin/cdktf` と設定ファイル `cdktf.json`、出力先 `cdktf.out/` は、CDKTF の名前のままです。

## 管理対象リソース

- `<PROJECT_ID>-db-backups` GCS バケット（DB バックアップ保管）
- `db-backup` Cloud Run Job（pg_dump 実行）
- `db-backup-daily` Cloud Scheduler（毎日 3:00 JST 起動）
- `backup-job@<PROJECT_ID>.iam.gserviceaccount.com` SA とその IAM 設定（`roles/run.invoker` は `db-backup` Job リソース限定で付与）
- `backend-service@<PROJECT_ID>.iam.gserviceaccount.com` SA とその IAM 設定（`toique-backend` が参照する Secret の読み取りだけを付与。Secret 本体は管理対象外で、先に作成しておく）
- `github-pool` Workload Identity Pool
- `github-provider` Workload Identity Pool Provider（OIDC、`attribute_condition` で `repository` × `ref` をガード）
- `github-deployer@<PROJECT_ID>.iam.gserviceaccount.com` SA とその IAM 設定
- WIF → SA binding（`principal://` subject で `repo:<owner>/<repo>:ref:refs/heads/main` のみ許可）
- runtime SA への `roles/iam.serviceAccountUser` 個別 binding（Compute default SA + `backup-job` + `backend-service`）

## 必要な環境変数

`cdktn synth` / `cdktn deploy` を実行する前に export しておく:

| 環境変数             | 用途                                                                                 | デフォルト           | 必須？                                               |
| -------------------- | ------------------------------------------------------------------------------------ | -------------------- | ---------------------------------------------------- |
| `GCP_PROJECT_ID`     | 対象 GCP プロジェクト ID                                                             | `example-project-id` | 任意 (apply 時に必要)                                |
| `GCP_PROJECT_NUMBER` | WIF principal URL で利用するプロジェクト番号                                         | -                    | **必須** (未設定なら `cdktn synth` がエラーで落ちる) |
| `GCP_REGION`         | Cloud Run / GCS の region                                                            | `asia-northeast1`    | 任意                                                 |
| `GITHUB_REPOSITORY`  | WIF が認可する `OWNER/REPO`                                                          | -                    | **必須** (未設定なら `cdktn synth` がエラーで落ちる) |
| `ARTIFACT_REPO`      | Artifact Registry リポジトリ名                                                       | `toique`             | 任意 (既定値以外を使う場合は import 手順でも必須)    |
| `TF_STATE_BUCKET`    | Terraform state を保管する GCS バケット名 (Backend バケット、CDKTF 管理外で事前作成) | -                    | **必須** (未設定なら `cdktn synth` がエラーで落ちる) |

未設定の必須環境変数がある場合は `cdktn synth` が fail-fast でエラーになる。
任意項目のみ未設定なら synth は可能だが、実行時に必要な値が不足すると apply 時に GCP 側でエラーになる。

## 通常運用

```bash
cd infra
npm ci

# 必須 env を export
export GCP_PROJECT_ID=your-gcp-project-id
export GCP_PROJECT_NUMBER=123456789012
export GCP_REGION=asia-northeast1
export GITHUB_REPOSITORY=owner/repo
export TF_STATE_BUCKET=your-terraform-state-bucket
# 既定の `toique` 以外のリポジトリ名を使う場合のみ export
# export ARTIFACT_REPO=your-artifact-repo

# 認証 (個人 or 適切な権限を持つアカウント)
gcloud auth login
gcloud auth application-default login

# 変更内容の確認
./bin/cdktf synth
./bin/cdktf diff

# 適用
./bin/cdktf deploy
```

## CI での設定ミスの検査

`infra/` を変更する PR では、`.github/workflows/infra.yml` が synth の出力を検査する。次のどちらかがあるとジョブが失敗する。

- Trivy の MEDIUM 以上の指摘
- 誰でもアクセスできることを表す値（`allUsers`、`allAuthenticatedUsers`、`publicRead`、`publicReadWrite`、`authenticatedRead`）

値も検査するのは、ACL による公開や、Secret Manager などバケット以外のリソースの IAM による公開を、Trivy が見逃すことがあるためである。

失敗したら `main.ts` を直す。Trivy の指摘のうち直さないと決めたものは、理由を添えて `infra/.trivyignore` に ID を書く。

除外を認めるのは `backup-bucket` の指摘だけである。ほかのリソースでも除外したいときや、公開が必要なリソースを足すときは、`infra.yml` の検査の条件も変える。

次の設定は、この検査では検出できないことがある。レビューで確かめる。

- サービスアカウントへの過剰な権限（`roles/editor` など）
- 上の値を使わない公開（Cloud Run サービスの `invoker_iam_disabled` など）

## Terraform Backend バケット（GCS）の事前準備（初回のみ）

CDKTF の state は GCS バケットで一元管理する。Backend バケット自体は CDKTF 管理外で事前作成する（chicken-and-egg を避けるため）。

```bash
# 環境変数を export 済みの前提
gcloud storage buckets create gs://$TF_STATE_BUCKET \
  --project=$GCP_PROJECT_ID \
  --location=$GCP_REGION \
  --default-storage-class=STANDARD \
  --uniform-bucket-level-access \
  --public-access-prevention

# Versioning を有効化（state 破損時のロールバックに必須）
gcloud storage buckets update gs://$TF_STATE_BUCKET --versioning

# 非現行バージョンを 30 日で削除する Lifecycle ポリシー（コスト抑制）
cat > /tmp/tfstate-lifecycle.json <<'EOF'
{
  "rule": [
    {"action": {"type": "Delete"}, "condition": {"daysSinceNoncurrentTime": 30}}
  ]
}
EOF
gcloud storage buckets update gs://$TF_STATE_BUCKET \
  --lifecycle-file=/tmp/tfstate-lifecycle.json
```

## 既存リソースの取り込み（初回のみ）

WIF Pool / Provider / `github-deployer` SA は元々 gcloud で手動構築されていた。これらを CDKTN 管理下に取り込むには、`terraform import` を 1 回実行する必要がある。**未 import の状態で `./bin/cdktf deploy` すると「既存リソースが存在する」というエラーで失敗する。**

`cdktn-cli`（`cdktf-cli` も同様）に `import` サブコマンドは無いため、`./bin/cdktf` は import を扱わない。`./bin/cdktf synth` で生成した Terraform JSON のディレクトリで、`terraform` を直接実行する。

> **未検証**: 以下の手順は `cdktn-cli` のコマンド一覧とリソースの論理 ID（`infra/main.ts` の construct ID）から組み立てたもので、実機では未実行。初回の実行時はアドレスと ID を `terraform plan` で確かめる。

### import 手順

```bash
cd infra

# 環境変数を export 済みの前提

# 0. Terraform JSON を生成して、そのディレクトリで terraform を初期化する
#    （スタック名は infra/main.ts の `new MyStack(app, 'toique-infra')`）
./bin/cdktf synth
cd cdktf.out/stacks/toique-infra
terraform init

# 以降の `terraform import <リソースアドレス> <ID>` の左辺は、cdk.tf.json の論理 ID
# （infra/main.ts の construct ID と同じ）で指定する。
#
# IAM member（4・5・6・7・8-iam）は、指定した member の binding が実在する場合だけ import する。
# 実在しない binding を import すると `Cannot find binding` で失敗する。
# 実在しないものは import を省き、`./bin/cdktf deploy` で新規に追加する。

# 1. WIF Pool
terraform import google_iam_workload_identity_pool.github-pool \
  projects/$GCP_PROJECT_ID/locations/global/workloadIdentityPools/github-pool

# 2. WIF Provider
terraform import google_iam_workload_identity_pool_provider.github-provider \
  projects/$GCP_PROJECT_ID/locations/global/workloadIdentityPools/github-pool/providers/github-provider

# 3. github-deployer SA
terraform import google_service_account.github-deployer-sa \
  projects/$GCP_PROJECT_ID/serviceAccounts/github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com

# 4. SA への各 role (3 件)
for role in run-admin artifactregistry-writer secretmanager-secretAccessor; do
  case "$role" in
    run-admin) ROLE='roles/run.admin' ;;
    artifactregistry-writer) ROLE='roles/artifactregistry.writer' ;;
    secretmanager-secretAccessor) ROLE='roles/secretmanager.secretAccessor' ;;
  esac
  terraform import "google_project_iam_member.github-deployer-$role" \
    "$GCP_PROJECT_ID $ROLE serviceAccount:github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com"
done

# 5. runtime SA への SA User binding (Compute default SA)
terraform import google_service_account_iam_member.github-deployer-compute-sa-user \
  "projects/$GCP_PROJECT_ID/serviceAccounts/$GCP_PROJECT_NUMBER-compute@developer.gserviceaccount.com roles/iam.serviceAccountUser serviceAccount:github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com"

# 6. runtime SA への SA User binding (backup-job)
terraform import google_service_account_iam_member.github-deployer-backup-sa-user \
  "projects/$GCP_PROJECT_ID/serviceAccounts/backup-job@$GCP_PROJECT_ID.iam.gserviceaccount.com roles/iam.serviceAccountUser serviceAccount:github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com"

# 7. WIF → SA binding (principal:// で main branch subject に限定)
#    既存が広い principalSet:// の binding だけの場合は、この import を省く（deploy で追加される）
terraform import google_service_account_iam_member.github-deployer-wif-binding \
  "projects/$GCP_PROJECT_ID/serviceAccounts/github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com roles/iam.workloadIdentityUser principal://iam.googleapis.com/projects/$GCP_PROJECT_NUMBER/locations/global/workloadIdentityPools/github-pool/subject/repo:$GITHUB_REPOSITORY:ref:refs/heads/main"

# 8. Secret Manager シークレット本体 (1件)
#    アプリ用 DATABASE_URL とは別の direct connection 用接続文字列。
#    値の作成手順は docs/backup.md を参照。
terraform import "google_secret_manager_secret.backup-secret-BACKUP_DATABASE_URL" \
  "projects/$GCP_PROJECT_ID/secrets/BACKUP_DATABASE_URL"

# 8-iam. backup-job SA が BACKUP_DATABASE_URL を読めるようにする IAM binding
terraform import "google_secret_manager_secret_iam_member.backup-sa-secret-BACKUP_DATABASE_URL" \
  "projects/$GCP_PROJECT_ID/secrets/BACKUP_DATABASE_URL roles/secretmanager.secretAccessor serviceAccount:backup-job@$GCP_PROJECT_ID.iam.gserviceaccount.com"

# 9. Artifact Registry リポジトリ
terraform import google_artifact_registry_repository.artifact-repo \
  "projects/$GCP_PROJECT_ID/locations/$GCP_REGION/repositories/${ARTIFACT_REPO:-toique}"

cd ../../..
```

import 後に `./bin/cdktf diff` を実行し、差分が以下の意図したものだけであることを確認してから `./bin/cdktf deploy` する:

- `attribute_condition` の変更（広い → 厳格）
- import を省いた IAM member の追加（厳格な `principal://` binding など、実在しなかったもの）
- 既存の `principalSet://...attribute.repository_owner/...` 等の広い binding がある場合、それは Terraform 管理外なので diff には現れない（後述「広い binding の手動確認・削除」で対処）

### `./bin/cdktf deploy` 適用時の挙動と既存 Workflow への影響

GCP の WIF `attribute_condition` は **Google STS の token 交換時点** で評価されるため、apply の影響は以下のように分かれる:

- 既に STS 交換済みの access token を保持しているステップ → 引き続き動作（access token の TTL が切れるまで）
- apply 後に新たに STS 交換が必要なステップ → 新条件で評価され、満たさない場合は認証失敗

つまり apply の瞬間に進行中の Workflow が即座に途切れるわけではないが、access token の更新タイミング以降は新条件が適用される。GitHub Actions の OIDC token そのものは GitHub が常に発行する（`attribute_condition` は GitHub 側の token 発行を制御しない）。

apply 前にすでに「同オーナー他リポ」から OIDC を使っていた場合、その他リポは新条件で STS 交換に失敗するようになる点に注意。

### 広い binding の手動確認・削除（重要）

`google_service_account_iam_member` は **加算的 (additive)** で、Terraform 管理外の既存 binding は触らない。本 PR の apply で「新しい厳格な binding が追加」されるだけで、既存に広い `principalSet (owner 単位)` の binding が残っていれば **依然として広い権限が有効** な状態になる。apply 後に必ず手動で確認・削除すること:

```bash
# 既存の workloadIdentityUser binding を全件取得
gcloud iam service-accounts get-iam-policy \
  github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com \
  --format=json \
  | jq '.bindings[] | select(.role == "roles/iam.workloadIdentityUser")'

# 期待される member は以下 1 件のみ:
#   principal://iam.googleapis.com/projects/$GCP_PROJECT_NUMBER/locations/global/workloadIdentityPools/github-pool/subject/repo:$GITHUB_REPOSITORY:ref:refs/heads/main
#
# 上記以外（特に `attribute.repository_owner/...` や `attribute.repository/...` の
# 別 owner/repo, 別 branch の binding）があれば手動削除する:
gcloud iam service-accounts remove-iam-policy-binding \
  github-deployer@$GCP_PROJECT_ID.iam.gserviceaccount.com \
  --role=roles/iam.workloadIdentityUser \
  --member="<削除する member の値>"
```

### backup-sa の旧 Project-wide `roles/run.developer` 削除

`infra/main.ts` の H-4 対応で、`backup-sa` (`backup-job@<PROJECT_ID>.iam.gserviceaccount.com`) の Cloud Run 実行権限を Project 全体の `roles/run.developer` から **`db-backup` Job リソース限定** の `roles/run.invoker` に縮小した。`./bin/cdktf deploy` は新しい Job 単位 binding を **追加** するが、既存の Project IAM 上の `roles/run.developer` は加算性のため自動削除されない。apply 後に必ず手動で削除すること:

```bash
# 既存の Project IAM binding を確認
gcloud projects get-iam-policy $GCP_PROJECT_ID \
  --flatten="bindings[].members" \
  --filter="bindings.members:serviceAccount:backup-job@$GCP_PROJECT_ID.iam.gserviceaccount.com" \
  --format="table(bindings.role)"

# `roles/run.developer` があれば削除（縮小後は不要）
gcloud projects remove-iam-policy-binding $GCP_PROJECT_ID \
  --member="serviceAccount:backup-job@$GCP_PROJECT_ID.iam.gserviceaccount.com" \
  --role=roles/run.developer

# 確認: Job リソース単位の binding が新しく入っていることをチェック
gcloud run jobs get-iam-policy db-backup \
  --region=$GCP_REGION --project=$GCP_PROJECT_ID
# 期待: roles/run.invoker に serviceAccount:backup-job@... が 1 件
```

### Artifact Registry クリーンアップポリシー初回適用時の注意

`infra/main.ts` で定義している `cleanupPolicies` は、`cleanupPolicyDryRun` を指定していないため、条件にマッチしたバージョンを実際に削除する。削除するのは Artifact Registry が定期的に実行するバックグラウンドジョブで、`./bin/cdktf deploy` の適用と同時ではない。公式ドキュメントでは、変更は約 1 日以内に反映される（[Cleanup policy](https://cloud.google.com/artifact-registry/docs/repositories/cleanup-policy)）。本リポジトリでは以下の 3 ルールを設定している:

- `keep-latest-3` (KEEP): イメージ（`backend` / `backup`）ごとに最新 3 件は何があっても保持
- `delete-untagged` (DELETE): タグなしイメージを 1 日後に削除
- `delete-older-than-7-days` (DELETE): 7 日経過したイメージを削除（KEEP > DELETE で評価されるため最新 3 件は守られる）

保持数と日数は、Artifact Registry の無料枠（0.5 GiB）前後に収まるように決めている。保持から外れたイメージは削除されるため、[`docs/manual-deploy.md` のロールバック手順](../docs/manual-deploy.md#ロールバック)にある `update-traffic` での切り戻しは、対象のイメージが残っている範囲でしか当てにできない。Cloud Run がイメージのコピーを保持すると[公式ドキュメント](https://docs.cloud.google.com/run/docs/deploying)が述べているのは、配信中のリビジョンがそのイメージを使っている間である。

**古い版を再ビルドして戻す手順**:

CI の完了で新しく始まる Deploy は、CI を通った main の最新コミットだけをデプロイし、イメージもそのコミットから再ビルドする。旧コミットの CI を再実行しても、CI の SHA が現在の main と異なるため、deploy はイメージをビルドしない。一方、過去にデプロイした Deploy の実行を再実行すると、元の `GITHUB_SHA` のまま旧コミットがデプロイされる（[GitHub のドキュメント](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)）。main と本番が食い違い、次のマージのデプロイで戻した内容が失われるため、この再実行は復旧に使わない。そこで、戻り先の内容を新しいコミットとして main へマージする。

1. 最新の main からトピックブランチを切る。
2. 戻り先より後の変更を打ち消す。`<戻り先>` には戻したい状態のコミットを指定する（このコミット自体の変更は残る）。範囲にマージコミットがあると、`-m` を指定しない `git revert` は途中で失敗する。先に `git rev-list --merges <戻り先>..HEAD` を実行し、何も出力されないことを確認する。出力がある場合、この手順は使えないため、出力されたマージコミットより後の戻り先を選ぶ。

   ```bash
   git revert --no-commit <戻り先>..HEAD
   ```

3. 適用済みの DB マイグレーションは `git revert` では戻らないため、コミット前にマイグレーションとスキーマ定義を現在の内容に戻す。パスの先頭の `:/` はリポジトリルートを指すため、`infra/` などのサブディレクトリでも実行できる。

   ```bash
   git restore --source=HEAD --staged --worktree :/db/migrations :/backend/src/schema.ts
   ```

4. 戻り先のコードが現在の DB スキーマで動くことを確認して、コミットする。
5. PR を作成して main へマージする。
6. 戻り先の `deploy.yml` がトラフィック 0% でのデプロイ（`no_traffic: true`）を導入する前の版の場合は、Deploy の実行が終わるのを待ち、`Backend (Cloud Run)` ジョブの成功を確認した後に、次のコマンドで最新のリビジョンへ切り替える。手順 2 で `deploy.yml` も旧版に戻り、旧版はトラフィックを切り替えないため、実行しないと Backend は不具合のある版のままになる。旧版の smoke-test は切り替え前の不具合のある版を検査するため、Deploy 全体は失敗することがある。

   ```bash
   gcloud run services update-traffic <サービス名> \
     --region=<リージョン> \
     --project=<GCP_PROJECT_ID> \
     --to-latest
   ```

   切り替えた後に `gh workflow run production-smoke.yml` を実行し、本番の検査が成功することを確認する。

   該当するかは `git grep -n 'no_traffic: true' <戻り先> -- :/.github/workflows/deploy.yml` で確かめる（何も出力されなければ該当する）。手順 2 は本書も戻り先の版に戻すため、この手順は revert の前に控える。

**初回 `./bin/cdktf deploy` の挙動**:

既存環境で 7 日以上前のタグ付きイメージが残っている場合、初回 apply の後、約 1 日以内にそれらが（最新 3 件を除き）すべて削除される。ロールバック先として古いタグを参照していた場合は事前に対象を確認しておくこと。

挙動を事前に確認したい場合は、二段階で適用する。

1. Cloud Audit Logs で、Artifact Registry の「データ書き込み」の監査ログを有効にする（既定では無効）。
2. `infra/main.ts` の `ArtifactRegistryRepository` リソースに `cleanupPolicyDryRun: true` を一時的に追加して apply する。
3. 1 日以上待ち、監査ログの `BatchDeleteVersions`（`validateOnly` が `true`）で削除候補を確認する。
4. `cleanupPolicyDryRun` を外して apply する。

ログのフィルタは [Test your policies with a dry run](https://cloud.google.com/artifact-registry/docs/repositories/cleanup-policy#dry-run) を参照する。

## バックアップ関連の運用は `docs/backup.md` を参照
