# Toique へのコントリビュート

Toique へのご関心、誠にありがとうございます。本プロジェクトは公開リポジトリであるため、コードの品質とセキュリティを確保するために、コントリビューターの皆様（AIエージェントを含む）には以下のガイドラインに従っていただくようお願いしています。

## コスト方針 (Cost Policy) — 最重要

本プロジェクトは公開 OSS であり、**CI/CD および自動化ワークフローに組み込んでよいのは、公開 OSS リポジトリで完全無料 (課金が一切発生しない) な SaaS / AI / ツールのみ** です。

- LLM プロバイダの API キー (`GEMINI_API_KEY` / `GOOGLE_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 等) や従量課金の検索 API キー (`TAVILY_API_KEY` / `EXA_API_KEY` 等) を GitHub Secrets に登録し、CI から呼び出す構成の追加は **禁止** です。
- 「無料枠に収まる前提」での従量課金 API 利用も禁止です。レート制限超過で課金が始まる構造そのものを禁止しています。
- 有料プラン / 有料トライアル / クレジットカード登録を必要とするサービスの導入も禁止です。
- 開発者個人のローカル環境で、自分の負担で AI ツールを使うことは問題ありません。禁止しているのは CI/CD への組み込みです。

このポリシーに反する Pull Request は、内容の良し悪しにかかわらずクローズされます。例外を検討したい場合は PR ではなく Issue で提案してください。
完全な規範は [AGENTS.md](AGENTS.md) を参照してください。

## セキュリティガイドライン (Security Guidelines)

インフラ構成、認証情報、およびシークレット（例: 環境変数、APIキー、プライベートキーなど）が意図せず公開リポジトリへコミット・Pushされることを防ぐため、以下の遵守をお願いいたします。

### 1. ローカル環境のセットアップと Pre-commit の実行

当プロジェクトでは、コミット前にシークレットや禁止ファイルを検知するための `Husky` 経由の pre-commit hook を導入しています。以下の手順で必ず依存関係をインストールしてください。

```bash
# リポジトリ直下で依存関係をインストール（これによってHuskyフックが有効化されます）
bun install
```

また、より強力な内容ベースのシークレットスキャンのため、ローカルへの `gitleaks` のインストールを推奨しています（例: macOSの場合は `brew install gitleaks`）。未インストールの場合は CI 側での検知に委ねられます。

さらに、VS Code 環境では `.vscode/settings.json` により、UI からのフック回避（`git.allowNoVerifyCommit: false`）や意図しない一括コミット（`git.enableSmartCommit: false`）を防止し、ファイル保存時に機密ファイルの検知を即座に行う「シフトレフト」な対策を実施しています。

### 2. GitHub Secret Scanning と Push Protection

本リポジトリでは多層的な漏洩防止策を取っています。
リポジトリ管理者（もしくはフォーク先の管理者）は、**必ずリポジトリの Settings から GitHub Secret Scanning および Push Protection を有効化**してください（Settings > Security > Code security and analysis > Secret scanning > Push protection）。

### 3. CI における多層的な監査

プルリクエストを作成した際、以下のツールによって自動的にセキュリティおよび脆弱性チェックが走ります。

- **gitleaks / TruffleHog / secretlint**: シークレットの混入を防ぐためのスキャナーです。
- **osv-scanner / trivy**: 依存関係を通じたサプライチェーン攻撃（悪意あるパッケージによる環境変数の流出など）やインフラの構成ミスを検知します。

これらの CI ジョブが失敗した場合は、エラーログ（および PR に付与されるアノテーション）を確認し、修正を行ってから再度 Push してください。
※テスト用のダミー値などで偽陽性（False Positive）となった場合は、[docs/security/leak-prevention.md](docs/security/leak-prevention.md) に記載の手順に沿って例外登録を行ってください。

### 4. 万が一シークレットをコミットしてしまった場合

- 速やかに該当のシークレットを無効化（ローテート）してください。
- 履歴の改ざん（`force-push`）だけでは安全ではありません。必ずキー自体を無効化した上で、管理者へ報告してください。

### 5. シークレットが含まれているとして Push がブロックされた場合の対処 (Push Protection)

当リポジトリ（およびそのフォーク）では、CI 実行以前の層である **GitHub Push Protection** が有効化されている場合、シークレットを含むコミットを Push しようとすると、サーバーサイドで自動的に拒否されます（`remote: GitHub detected a secret` のようなエラーが出ます）。

ブロックされた場合は、以下の手順で対応してください：

1. 本当に機密情報を含んでいた場合、ただちにそのシークレットを無効化（ローテーション）してください。
2. `Git` の履歴から該当のシークレットを完全に取り除くため、直前のコミットであれば `git commit --amend`、それ以前のコミットであれば `git rebase -i` を使用してコミットを修正し、シークレットを削除してから再 Push してください（履歴全体を書き換える必要がある場合は `BFG Repo-Cleaner` や `git filter-repo` を検討してください）。
3. もしテスト用のダミー値などで誤検知（False Positive）となった場合は、Push 時にターミナルに表示される URL にアクセスし、誤検知としてブロックを解除（bypass）した上で Push してください。

## 開発フロー

- 開発に着手する前に、Issue を作成またはアサインされていることを確認してください。
- 作業は `main` ブランチから切ったトピックブランチで行い、PRの作成時には指定のテンプレートに従って記載をお願いします。
- ローカルで `bun run format:check`, `bun run lint`, `bun run typecheck`, `bun run test` が通ることを必ず確認してください。
- frontend の `typecheck` は、backend のルート定義から API の型を生成して使います。frontend だけを変更する場合も、先に `bun install --cwd backend` で backend の依存をインストールしてください。frontend の `build` は型を検査しません。
- `backend/src/` の変更をコミットすると、pre-commit が frontend の `typecheck` を実行します。backend だけを変更する場合も、先に `bun install --cwd frontend` で frontend の依存をインストールしてください。
