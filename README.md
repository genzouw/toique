# Toique（トイク）

> LINE問い合わせ受付 SaaS

LINE公式アカウントを接続し、対話型フォームで問い合わせを受け付け、構造化データとして管理画面で確認できる SaaS。

## ドキュメント

- [設計書（2026-04-16）](docs/superpowers/specs/2026-04-16-toique-line-inquiry-saas-design.md)
- [Phase 1 実装計画](docs/superpowers/plans/2026-04-16-line-foundation-implementation.md)

## ステータス

**Phase 1 (LINE連携基盤) 実装完了**

- LINE Webhook 受信 + 署名検証
- メッセージ受信ログ
- テキストメッセージへのオウム返し応答
- LINEチャネル登録/一覧/削除 API
- 受信メッセージ一覧 API

**Phase 2b (管理画面・最小) 実装完了**

- ダッシュボード（登録チャネル数・受信メッセージ数）
- LINEチャネル管理（登録/一覧/削除）
- 受信メッセージ一覧（受信時刻・種別・テキスト）

**Phase 2a (認証 + マルチテナント) 実装完了**

- Email + Password 認証 (better-auth)
- テナント単位のデータ分離 (line_channels / messages は tenant_id で絞り込み)
- サインアップ → Onboarding (組織名入力) → 管理画面 のフロー
- 未認証は `/login` へ、テナント未登録は `/onboarding` へ自動リダイレクト

**Phase 3 (フォームエンジン) 実装完了**

- JSONスキーマ駆動の対話型フォーム (choice / text / end)
- trigger キーワード で起動、LINE Quick Reply で選択肢表示
- セッション進行・完了で submission 自動記録
- 管理画面: フォーム一覧・作成・編集 (JSONエディタ) / 問い合わせ一覧

## フォーム動作確認例

チャネル登録 + フォーム公開後、LINE から trigger キーワード (例: `査定`) を送ると:

1. カテゴリ選択 (Quick Reply) → ユーザーがタップ
2. ブランド名入力 → ユーザーがテキスト送信
3. 完了メッセージ + 管理画面の「問い合わせ」に記録

フォームスキーマの例は `frontend/src/pages/form-edit/schema.ts` の `DEFAULT_SCHEMA` を参照。

## 管理画面

`docker compose up -d` 後、http://localhost:5173 でアクセスできます。

初回は `/signup` から登録 → 組織名入力 → ダッシュボードへ遷移します。

## 開発環境

### 必要なもの

- Docker / Docker Compose
- Bun 1.3+（`minimumReleaseAge` の利用）
- Bun 1.4.4+（`minimumReleaseAgeExcludes` の `pkg@version` 指定の利用）
- Node.js 26（ホストで frontend のテストを実行する場合。`frontend/Dockerfile` と同じメジャー版）
- ngrok（LINE Webhook をローカルに公開する場合）

### ポート設定

ホストマシン側で他のローカルサービスと衝突しないよう、以下のポートを使用しています:

| サービス | ホスト側 | コンテナ側 |
| -------- | -------- | ---------- |
| frontend | 5173     | 5173       |
| backend  | 3000     | 3000       |
| postgres | 5433     | 5432       |

> postgres はローカルインストール版と衝突回避のため 5433 にしています。

### 初回セットアップ

```bash
# DBコンテナを起動
docker compose up -d db

# 依存パッケージインストール（backend だけを変更する場合も、コミット時に frontend の型検査が走る）
(cd frontend && bun install)
cd backend && bun install

# DBマイグレーション適用
DATABASE_URL=postgresql://toique:toique@localhost:5433/toique bun run db:migrate
```

### 開発サーバ起動

```bash
cd backend
DATABASE_URL=postgresql://toique:toique@localhost:5433/toique bun run dev
```

サーバが `http://localhost:3000` で起動します。

### Docker Compose 全部起動 (DB + backend)

```bash
docker compose up -d
docker compose logs -f backend
docker compose down       # 停止
docker compose down -v    # 停止 + DBデータ削除
```

> PostgreSQL 17 の頃に作った `pgdata` ボリュームは 18 のコンテナでは使えません。
> 18 へ更新したあと DB が起動せず、`docker compose logs db` に `Error: in 18+, these Docker images are configured to store database data ...` が出ている場合は、`docker compose down -v` でボリュームを作り直し、マイグレーションを再適用してください。
> ローカルの DB データは消えるため、残したいデータがある場合は、作り直す前に下の手順で退避してください。
> ログにこのエラーが無い場合は原因が別にある (ポートの競合など) ため、ボリュームは削除しないでください。

残したいデータを退避する場合は、17 のイメージでボリュームを `/var/lib/postgresql/data` へ直接マウントして `pg_dump` します。
`compose.yml` のタグを 17 に戻すだけでは退避できません。`compose.yml` のマウント先 (`/var/lib/postgresql`) では 17 が旧データを見つけられず、空の DB を新しく作るためです。

```bash
docker compose down
docker volume ls --filter name=pgdata   # ボリューム名を確認 (既定は toique_pgdata)
docker run -d --rm --name toique-pg17 \
  -v toique_pgdata:/var/lib/postgresql/data \
  public.ecr.aws/docker/library/postgres:17-alpine
until docker exec toique-pg17 pg_isready -U toique -h 127.0.0.1; do sleep 1; done
docker exec toique-pg17 pg_dump -U toique toique > toique-pg17.sql
docker stop toique-pg17
```

`toique-pg17.sql` にテーブルの定義とデータが入っていることを確認してから、ボリュームを作り直して戻します。

```bash
docker compose down -v
docker compose up -d db
until docker compose exec db pg_isready -U toique -h 127.0.0.1; do sleep 1; done
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U toique toique < toique-pg17.sql \
  && docker compose up -d \
  && rm toique-pg17.sql   # ローカル DB の中身が入っているためコミットしない
```

復元が途中で失敗した場合、`toique-pg17.sql` は削除されずに残ります。原因を直してから、`docker compose down -v` からやり直してください。

### マイグレーション

スキーマ変更後:

```bash
cd backend
DATABASE_URL=postgresql://toique:toique@localhost:5433/toique bun run db:generate
DATABASE_URL=postgresql://toique:toique@localhost:5433/toique bun run db:migrate
```

### テスト

```bash
cd backend
DATABASE_URL=postgresql://toique:toique@localhost:5433/toique bun run test
```

DBを使うテストがあるため、事前に `docker compose up -d db` が必要です。

## LINE 動作確認手順 (Phase 1)

### 1. LINE Developers で Messaging API チャネル作成

1. https://developers.line.biz/console/ にアクセス
2. プロバイダー作成 → 新規チャネル → Messaging API
3. 作成後、以下を控える:
   - **Channel ID** (Basic settings)
   - **Channel secret** (Basic settings)
   - **Channel access token (long-lived)** (Messaging API → Issue)

### 2. ngrok でローカルを公開

別ターミナルで:

```bash
ngrok http 3000
```

表示される `https://xxxx.ngrok-free.app` を控える。

### 3. Toique にチャネルを登録

```bash
curl -X POST http://localhost:3000/api/v1/line-channels \
  -H 'content-type: application/json' \
  -d '{
    "channelId": "ここにChannel ID",
    "channelSecret": "ここにChannel secret",
    "channelAccessToken": "ここにaccess token",
    "displayName": "テスト用チャネル"
  }'
```

レスポンスの `channelId` がそのまま Webhook URL のパスになる。

### 4. LINE Developers に Webhook URL を登録

LINE Developers Console → Messaging API 設定 →

- **Webhook URL**: `https://xxxx.ngrok-free.app/webhooks/line/<Channel ID>`
- **Use webhook**: ON
- **Auto-reply messages**: OFF
- **Greeting messages**: OFF (任意)

「Verify」ボタンを押して `Success` が出ることを確認。

### 5. LINE 公式アカウントを友だち追加

LINE Developers Console の Messaging API 設定タブにある QR コードをスマホの LINE で読み取る。

### 6. メッセージを送信

LINE で公式アカウントに「こんにちは」と送る。

期待される動作:

- 即座に「こんにちは」とオウム返しで返信される
- バックエンドのログに受信ログが出る
- 以下で受信内容を確認できる:

```bash
curl -s http://localhost:3000/api/v1/messages | jq
```

### トラブルシュート

- **Verify が Failed**: ngrok URL が `https` であること、Webhook URL のパスが `/webhooks/line/<Channel ID>` (Channel **ID**であって Bot Basic ID ではない) であることを確認
- **オウム返しが返らない**: backend のログに `[line-webhook] event handling failed` が出ていないか確認。Channel access token が正しいか再確認
- **404 Not Found**: backend が `3000` で起動しているか確認

## API リファレンス (Phase 1)

| Method | Path                        | 説明                                            |
| ------ | --------------------------- | ----------------------------------------------- |
| GET    | `/health`                   | DB接続を含むヘルスチェック                      |
| POST   | `/webhooks/line/:channelId` | LINE Webhook (LINEプラットフォームから呼ばれる) |
| GET    | `/api/v1/line-channels`     | LINE チャネル一覧                               |
| POST   | `/api/v1/line-channels`     | LINE チャネル登録                               |
| PATCH  | `/api/v1/line-channels/:id` | LINE チャネルの認証情報を更新                   |
| DELETE | `/api/v1/line-channels/:id` | LINE チャネル削除                               |
| GET    | `/api/v1/messages`          | 受信メッセージ一覧 (新しい順、最大100件)        |

## 技術スタック

- Backend: Hono 5 + Drizzle ORM + PostgreSQL 18 + (Phase 2: better-auth)
- Frontend: (Phase 2 で追加) React 19 + Vite + Tailwind 4
- 参考リポジトリ: [genzouw/ptasuku](https://github.com/genzouw/ptasuku)

## SEO

- OGP 画像は `frontend/public/ogp.png`（1200×630）を配信している。`ogp.svg` はその原本で、サービス名やキャッチコピーを変えるときは SVG を編集し、`rsvg-convert -w 1200 -h 630 ogp.svg -o ogp.png` で PNG を作り直す。主要SNS（X/Facebook/LINE）は SVG を解釈しないため、`index.html` の `og:image` / `twitter:image` は PNG を指している。詳細は [`docs/fork-setup.md`](docs/fork-setup.md) の「7. 手動編集が必要なアセット」を参照。

## ロードマップ

将来計画は [`docs/ROADMAP.md`](docs/ROADMAP.md) を参照。

## 品質・セキュリティの仕組み

### CI / CD

| Workflow                     | 目的                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `ci.yml`                     | frontend / backend の lint / typecheck / format / test / build                 |
| `deploy.yml`                 | Cloud Run / Cloudflare Pages へのデプロイ                                      |
| `restore-test.yml`           | DB バックアップの月次復旧検証                                                  |
| `db-backup-health-check.yml` | DB バックアップの失敗・起動漏れの日次検知。異常は Issue で通知                 |

### 静的解析・セキュリティスキャン

| Workflow           | 目的                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------- |
| `codeql.yml`       | GitHub CodeQL (JS/TS) による静的解析。push / PR / 週次                                      |
| `trivy.yml`        | 依存関係 / IaC / Dockerfile / secret の脆弱性スキャン。SARIF を Security タブにアップロード |
| `infra.yml`        | `infra/` の型検査と synth。synth の出力の設定ミス（公開設定など）も検査                     |
| `gitleaks.yml`     | コミット履歴を含むシークレットスキャン                                                      |
| `actionlint.yml`   | GitHub Actions YAML の lint                                                                 |
| `markdownlint.yml` | Markdown の lint (`.markdownlint-cli2.jsonc`)                                               |
| `lychee.yml`       | Markdown / HTML のリンク切れ検出 (`lychee.toml`)。push / PR / 週次                          |
| `knip.yml`         | 未使用コード・未使用依存の検出                                                              |

### コードレビューとAI自動化

- **CodeRabbit** (`.coderabbit.yaml`): profile=assertive。本番自動デプロイ運用のため高感度
- **Qodo Merge (PR Agent)**: 導入していません。恒久的な無料プランが存在せず、本リポジトリは [Qodo for Open Source](https://docs.qodo.ai/open-source-program) の条件（star 200 以上）を満たさないためです。未使用のまま残っていた `.pr_agent.toml` は削除しました。

> [!NOTE]
> **導入のための手動事前作業:**
>
> 1. **CodeRabbit**: [CodeRabbit GitHub App](https://github.com/apps/coderabbitai) をインストールします。公開リポジトリは無料で、`.coderabbit.yaml` を自動的に読み込みます。
> 2. **Qodo Merge**: 導入しません。Qodo には恒久的な無料プランがなく（公式料金ページの FAQ に `We don't offer a permanent free tier` と明記）、無料で使えるのは 14 日間のトライアルか、審査制の [Qodo for Open Source](https://docs.qodo.ai/open-source-program) のみです。後者の条件は「公開 GitHub リポジトリであること」「star 200 以上、または Organization 内に star 200 以上の公開リポジトリが 1 つ以上あること」「継続的にメンテナンスされていること」「利用ポリシーの遵守」で、本リポジトリは star 数が条件に届いていません。対象外の場合はクレジット課金の通常プランとなるため、「CI から呼び出す AI は無料枠のみ」の方針（`.github/AI_AUTOMATION_SETUP.md` 第5節）に従い採用しません。
>
> CodeRabbit は GitHub App 側で推論が実行されるため、リポジトリに API キーを登録する必要はありません。

> [!IMPORTANT]
> **GitHub Models を利用した自前の AI ワークフローは廃止しました。**
> GitHub Models は 2026-07-30 に推論 API を含めて[完全に終了](https://github.blog/changelog/2026-07-30-github-models-is-now-retired/)しています。
> これに依存していた `ai-*.yml` 23 本と Composite Action `.github/actions/ai-web-search` は撤去済みです。
> 後継として案内される Microsoft Foundry / GitHub Copilot はいずれも課金または API キー管理を伴い、
> 「CI から呼び出す AI は無料枠のみ」という方針（`.github/AI_AUTOMATION_SETUP.md` 第5節）と両立しないため採用しません。
> AI によるレビュー・トリアージは上記の外部 App に一本化しています。

### PR / リポジトリ運用

| 仕組み                     | 説明                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PULL_REQUEST_TEMPLATE.md` | PR 説明の標準テンプレート                                                                                                                         |
| `stale.yml`                | 最終更新から 14 日で `stale`、最終更新から 16 日で自動クローズ（= stale 付与から約 2 日後）。`WIP` / `do-not-close` / `dependencies` ラベルは除外 |
| `pr_conflict_notify.yml`   | main push 時 / 日次で全 open PR のコンフリクト検出 → author へ通知                                                                                |
| `labeler.yml`              | 変更パスに応じて `backend` / `frontend` / `infra` / `root` ラベルを PR に自動付与（設定は `.github/labeler.yml`、必須チェックではない）           |
| `renovate.json`            | bun / npm / github-actions / docker を日次でグループ化 PR（Mend Renovate App）                                                                    |
| `CODEOWNERS`               | レビュー自動アサイン                                                                                                                              |

### ローカル開発時の品質ゲート

- **Husky** (`.husky/pre-commit`): lint-staged → 変更が backend / frontend に及ぶ場合は typecheck + test も実行。frontend の typecheck は、API の型を backend から生成するため、backend の変更でも実行する。backend のテストは、`DATABASE_URL` が未設定なら `.env.example` の値で DB に接続し、接続できなければテストだけを飛ばす（CI で実行される）
- **lint-staged** (ルート `package.json`): backend / frontend それぞれ ESLint --fix + Prettier

### シークレット漏洩防止

当プロジェクトは公開リポジトリであるため、誤ってシークレットをコミットしないよう以下の仕組みを導入しています。
詳しくは [`docs/security/leak-prevention.md`](docs/security/leak-prevention.md) を参照してください。

- **Pre-commit フック (`secretlint`, `gitleaks`)**: 開発者のローカル環境でコミット前にシークレットを検知します（`gitleaks` はローカルにインストールされている場合のみ実行され、検出時はコミットをブロック。未インストール時は警告のみでスキップし、CI 側の検知に委ねます）。
- **CI / GitHub Actions**: `gitleaks` および `trivy` を使用して PR および push 時に二重チェックを行います。

## セキュリティ報告窓口

脆弱性やシークレット漏洩を発見した場合は、公開のIssue等で報告せず、速やかにプライベートな窓口（[`SECURITY.md`](SECURITY.md) 参照）へご報告ください。

また、当プロジェクトでは開発者のローカル・リモートを問わず、シークレットの流出を防ぐための最終防壁として、本リポジトリ（およびフォーク先リポジトリ）での `GitHub Push Protection` の有効化を徹底しています。詳しくは [`docs/security/leak-prevention.md`](docs/security/leak-prevention.md) を参照してください。

### AI / 自動化機能の強化 (2025)

- **MCP (Model Context Protocol)**: `scripts/mcp-server.ts` を用いて、Claude Desktop や Cursor 等のローカル AI ツールから直接 Hono ルーティングや Drizzle DB スキーマを読み取れる仕組みを導入しています。詳細は `.github/AI_AUTOMATION_SETUP.md` を参照してください。

MCP サーバーは開発者のローカル環境で動作し、CI 側の推論基盤には依存しません。そのため GitHub Models の終了後も引き続き利用できます。
