# AGENTS.md — AI コーディングエージェント向けポリシー

本ドキュメントは、自律型コーディングエージェント (Jules / Devin / Codex / Claude Code / GitHub Copilot / Cursor / Cline / Windsurf / Aider / Sweep / PR-Agent 等) が、公開 OSS リポジトリ [`genzouw/toique`](https://github.com/genzouw/toique) で作業し Pull Request を作成するときに **必ず守るべき規範** を定義します。
キーワードの解釈は [RFC 2119](https://www.ietf.org/rfc/rfc2119.txt) ([日本語訳](https://www.nic.ad.jp/ja/tech/ipa/RFC2119JA.html)) に従います (MUST / MUST NOT / SHOULD / SHOULD NOT / MAY)。

このファイルは [agents.md 規格](https://agents.md/) に従って配置しています。Jules や Codex などの主要エージェントは、このファイルをリポジトリルートから自動的に読み込みます。

---

## 1. 最重要原則: 公開 OSS で完全無料の SaaS・AI・ツールのみを利用する

本リポジトリの CI/CD および自動化ワークフローでは、**公開 OSS リポジトリ向けに「完全無料で利用可能」な SaaS / AI / ツールのみ** を利用します。
「完全無料」の定義は、以下のすべてを満たすことです。

1. 公開 OSS リポジトリ (パブリックな GitHub リポジトリ) で利用する場合に、課金が一切発生しないこと
2. 利用にあたって従量課金 API キー / トークンを必要としないこと
3. 利用量・レート制限・期間制限を超えた瞬間に課金が始まる "無料枠" 型でないこと
4. 有料プラン / 有料ライセンス / 有料トライアル / シート課金 / クレジットカード登録を必要としないこと

上記をひとつでも満たさないサービスを組み込む PR は **MUST NOT** で、提出された場合は内容の良し悪しにかかわらず自動的にクローズされます。

### 1.1 MUST NOT — これらを含む PR は問答無用でクローズされます

- **MUST NOT**: LLM プロバイダの API キー / トークンを GitHub Secrets に登録し、CI ワークフロー / GitHub Action から呼び出す構成の追加。
  - 該当する API キー例 (これらに限らない):
    - `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`
    - `OPENAI_API_KEY`, `OPENAI_API_BASE_URL`
    - `ANTHROPIC_API_KEY`, `CLAUDE_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`
    - `MISTRAL_API_KEY`, `COHERE_API_KEY`, `GROQ_API_KEY`
    - `DEEPSEEK_API_KEY`, `PERPLEXITY_API_KEY`, `XAI_API_KEY`, `TOGETHER_API_KEY`
    - `HUGGINGFACE_API_TOKEN` (推論 API として使う場合)
  - **「無料枠内に収まる前提」での利用も MUST NOT です**。レート制限到達時に課金が始まる構造そのものを禁止しています。
  - **OpenAI 互換エンドポイント経由 (`OPENAI_API_BASE_URL` を Gemini や DeepSeek 等に向けるパターン) も同じく MUST NOT** です。鍵の名称ではなく「課金可能な API へ繋がる鍵を登録する行為」を禁止しています。
- **MUST NOT**: 禁止対象の API キーを **ワークフロー / 設定ファイルから参照** すること。`${{ secrets.GEMINI_API_KEY }}` のような記述を含むファイルを追加・変更した時点で違反です。鍵が未登録で当該ジョブが失敗・スキップされる状態であっても MUST NOT です。
- **MUST NOT**: 禁止対象の API キーの **登録手順・設定方法をドキュメント化** すること。`.github/AI_AUTOMATION_SETUP.md` / `README.md` / PR テンプレート / PR 本文の「デプロイ時の注意」への追記を含みます。
- **MUST NOT**: 「PR 自体は Secret を登録していない (登録するのはオーナー) ので違反ではない」という解釈でポリシーを回避すること。**Secret の登録を前提とする構成を持ち込んだ時点で違反** です。
- **MUST NOT**: 従量課金の外部 API キーを要する検索・スクレイピング系サービスの CI 組み込み (`TAVILY_API_KEY`, `EXA_API_KEY`, `SERPAPI_KEY`, `BRAVE_API_KEY` 等)。
- **MUST NOT**: 有料プラン / 有料ライセンス / 有料トライアル / クレジットカード登録を必要とするサービスの CI 組み込み。
- **MUST NOT**: 公開 OSS リポジトリでも Pro プラン以上を要求する SaaS の追加。
- **MUST NOT**: リポジトリオーナーに新規 Secret の発行・登録を依頼する PR (OIDC / 公開鍵証明を用いず、人手で鍵を回す構成のもの)。
- **MUST NOT**: 既存テスト / lint / セキュリティスキャンをスキップ / 無効化 / コメントアウトして提出すること。
- **MUST NOT**: 既に本リポジトリに導入済みのツールと機能が重複する追加 (`.github/workflows/` 配下を必ず事前確認すること)。
- **MUST NOT**: サードパーティ GitHub Action をタグ参照 (`@v1` 等) のみで導入すること。**フルコミット SHA で pin** してください。
- **MUST NOT**: ローカル LLM (Ollama / llama.cpp / LocalAI / vLLM 等) を CI の runner 上で起動し、その推論結果を使う自動化の追加。PR レビュー、Issue トリアージ、アクセシビリティ検査、ドキュメント生成、ハルシネーション検知など、用途を問いません。
  - API キーも課金も不要ですが、それは採用の理由になりません。runner の CPU で動かせる小型モデル (`qwen2.5-coder:0.5b` 等) は出力の質が低く、有害な修正提案を PR に投稿した実例があります ([genzouw/monopo#664](https://github.com/genzouw/monopo/issues/664))。
  - 「完全無料・シークレットレスな AI 自動化」を掲げた [genzouw/toique#961](https://github.com/genzouw/toique/pull/961) は、同種の PR としてクローズ済みです。類似の PR を作成しないでください。
  - モデルや実行方法を差し替えても (別のモデル、別のランタイム、コンテナ実行、self-hosted runner) 同じく MUST NOT です。
  - 禁止しているのは CI/CD および自動化ワークフローへの組み込みです。開発者個人の端末で Ollama 等を動かすことは **MAY** です。

### 1.2 SHOULD — 強く推奨される慣行

- **SHOULD**: 公式 (GitHub / OpenSSF / 主要 OSS 組織) または Verified creator の発行元から提供される GitHub Action / GitHub App を優先する。
- **SHOULD**: ワークフローの `permissions:` は最小権限から始める (`contents: read` を既定とし、必要なジョブで個別に書込権限を付与)。
- **SHOULD**: ワークフローに `concurrency:` を設定し、同一 PR / ref への多重起動を抑止する。
- **SHOULD**: 判断に迷う場合は PR を作らず、Issue でリポジトリオーナー (@genzouw) に相談する。

### 1.3 MAY — 採用してよい構成

- **MAY**: GitHub Marketplace の「公開 OSS リポジトリ向け完全無料プラン」で提供される Action / App。
- **MAY**: GitHub App の「公開 OSS リポジトリ向け完全無料枠」で、API キーの登録が不要なもの (例: CodeRabbit の OSS 無料枠)。
- **MAY**: 完全無料で配布されている GitHub Action (Marketplace 登録の有無は問わない)。
- **MAY**: リポジトリ内で完結するスクリプト / Make ターゲット (外部 SaaS 連携を伴わないもの)。
- **MAY**: 既存ワークフローのキャッシュ最適化、並列化、Action の SHA pin 更新といった、課金を伴わない構造改善。

**MAY に該当するかの判断は「公開リポジトリだから無料だろう」で済ませず、必ず §1.4 の手順で確認してください。**

### 1.4 採用前に必ず確認すること — 「公開リポジトリなら無料」は根拠になりません

GitHub Actions / GitHub App を採用する前に、以下を **MUST** 確認してください。ひとつでも確認できないものは採用できません。

1. **公式の料金ページで「公開 OSS リポジトリでは課金が一切発生しない」ことを確認する**。「Free プランがある」「無料枠がある」は根拠として無効です。
2. **OSS 無料枠に申請・審査・star 数などの条件がある場合、本リポジトリが現時点でその条件を満たしているかを確認する**。条件を満たしていないなら採用できません。将来満たす見込みがある、というのは理由になりません。
3. **無料トライアルで動く状態を「無料で使えている」と判断しない**。トライアルは期限が来れば止まり、止まったあとは CI 時間を消費するだけの死んだジョブになります。
4. **Action 本体が LLM の API キーを必須とするものでないことを、その Action の README / ドキュメントで確認する**。キーを与えなければ黙ってスキップする実装であっても、それは「無料で動いている」のではなく「動いていない」だけです。
5. **PR 本文に、上記を確認した根拠 URL と確認結果を日本語で明記する**。

導入済みのツールについても、**レビューやジョブが無言で何もしなくなっていないかを定期的に疑ってください**。実行ログが `success` でも、中身がスキップされているだけの場合があります。

### 1.5 ローカル環境と CI の区別

本ポリシーが禁止しているのは **CI/CD および自動化ワークフローへの組み込み** です。
開発者個人のローカル環境で、自分のアカウント・自分の負担で AI ツール (Claude Code / Cursor / Antigravity CLI（agy）等) を使うことは **MAY** です。

`ANTHROPIC_API_KEY` / `GEMINI_API_KEY` などを自分のシェルの環境変数として `export` して使うことは **MAY** です。
一方、同じ鍵を GitHub Secrets へ登録し CI から参照することは **MUST NOT** です。

### 1.6 回避してはならない解釈 (過去に実際に使われた抜け道)

**判定基準はただ一つです**: その変更をマージした結果、リポジトリオーナーが従量課金 API キーを発行・登録する必要が生じるなら **MUST NOT** です。
「設定方法をドキュメント化しただけ」「無料枠の範囲で使う」など、過去に使われた無効な理由づけの一覧は [`.github/AI_AUTOMATION_SETUP.md`](.github/AI_AUTOMATION_SETUP.md) 第5節を参照してください。

---

## 2. PR を作成する前のチェックリスト (MUST すべて満たす)

- [ ] 追加するサービスが「公開 OSS リポジトリで完全無料で利用可能」であることを、**公式の料金ページ / ドキュメントの URL** で証明している。
- [ ] LLM プロバイダの API キー / 従量課金 API キーを **追加も参照も要求もしていない**。`GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 等について、`secrets.*` からの参照・登録手順のドキュメント化・オーナーへの登録依頼のいずれも含まない (2.1 節のとおり機械的に確認すること)。
- [ ] 「無料枠内に収まる前提」の利用ではなく、「課金が一切発生しない構成」であることを PR 本文に明記している。
- [ ] 追加する GitHub Action は **フルコミット SHA で pin** している。
- [ ] `.github/workflows/` 配下の既存ワークフローと機能が重複していないことを確認した。
- [ ] 既存テスト / lint / セキュリティスキャンをスキップ・削除していない。
- [ ] リポジトリオーナーへ新規 Secret の登録を依頼していない。依頼が必要なら PR ではなく Issue で提案している。

### 2.1 チェックリストは自己申告で済ませないこと (MUST)

上記のチェックは「そのつもりで書いた」ではなく、**差分に対して禁止キー名を grep して** 確認してください。確認コマンドは [`.github/AI_AUTOMATION_SETUP.md`](.github/AI_AUTOMATION_SETUP.md) 第5節にあります。
チェック項目に注釈 (「※ 本 PR では設定方法のみドキュメント化」など) を付けて条件付きでチェックを入れる行為も **MUST NOT** です。注釈を付けたくなった時点で、その PR は作成対象外です。

## 3. PR 本文に必ず含めるべき情報

PR 説明文には以下を **MUST** で、**日本語で** 含めてください。

1. **目的**: この変更で何を改善したいか (1〜3 文)。
2. **変更内容**: 追加・更新・削除するファイルの一覧。
3. **「公開 OSS で完全無料」の証明**: 公式の料金ページ URL と、無料で利用できる条件の引用。外部サービスを一切追加しない変更ではその旨を明記。
4. **既存ツールとの重複がないことの確認**。
5. **マージ前に必要な手動セットアップ手順**: リポジトリ設定変更や App のインストールが必要なら、オーナーがそのまま実行できる粒度の番号付き手順で書く。
6. **想定リスクとロールバック手順**。
7. **動作確認結果**: ローカルで実行したコマンドとその結果。

## 4. 言語規約

- PR タイトル、PR 説明文、コミットメッセージ、ソースコード内コメント、ドキュメントは **日本語** で記載する。
- 技術用語 (GitHub Actions / CI/CD / API キー / Marketplace 等) と識別子は原語のままでよい。
- コミットメッセージおよび PR タイトルは [Conventional Commits](https://www.conventionalcommits.org/ja/v1.0.0/) に従う。
  - PR タイトルは `<type>(<scope>): <subject>` 形式にする。`type` は `build` / `chore` / `ci` / `docs` / `feat` / `fix` / `perf` / `refactor` / `revert` / `style` / `test` のいずれか、`scope` は任意、`subject` は大文字で始めない。
  - `🎨 Palette: …` `⚡ Bolt: …` `🛡️ Sentinel: …` のようなエージェント固有の接頭辞を **タイトルの先頭に置かない**。残したい場合は `fix(a11y): 🎨 Palette: …` のように `type` の後ろへ置く。
  - 規約違反のタイトルは `.github/workflows/semantic-pr-title.yml` の `normalize-pr-title` ジョブ (`scripts/normalize-pr-title.mjs`) が自動で `type` を付け直す。コミットメッセージからもペルソナ名からも型を判定できない場合は自動修正されず PR にコメントが付くので、その指示に従ってタイトルを自分で直す。

## 5. 例外申請プロセス (SHOULD)

本ポリシーから外れる導入を検討したい場合は、PR を作成する **前に** Issue で提案し、リポジトリオーナー (@genzouw) の明示的な承認を **SHOULD** 取得してください。承認のない有料サービス導入 PR は自動的にクローズされます。
Issue では「なぜ既存の無料サービスでは目的を達成できないか」「課金リスクをどう管理するか」を明確に書いてください。

「とりあえず PR を作って判断してもらう」というアプローチは取らないでください。レビューコストが発生し、結果として全員の生産性を下げます。

## 6. 判断に迷ったときのフローチャート

迷ったら次の順番で安全側に倒してください。

1. 課金が一切発生しないことに 100% の確信が持てない → PR を作らずに Issue で提案する。
2. 既存ツールと重複しているか判断できない → PR を作らずに Issue で提案する。
3. 新規 Secrets / 追加権限が必要である → PR を作らずに Issue で提案する。

## 7. 本リポジトリ固有の注意事項

- **パッケージマネージャ**: **Bun のみ**。`npm` / `yarn` / `pnpm` を CI や `package.json` の `scripts` に追加してはいけません (MUST NOT)。例外は次の 2 つだけです。
  - **`infra/` の依存管理**: `infra/` は `package-lock.json` で依存を固定しており、`bun.lock` を持ちません。bun ではロックファイルによる固定と `package.json` の入れ子の `overrides` が効かないため、`infra/` だけは npm で依存を入れ、その依存のコマンドを `npx` で呼びます (例: `npm ci` / `npx tsc`)。
  - **CI での単体 CLI の一時実行**: リポジトリの依存に含まれないツールを `npx` / `npm install --global` で実行するときは、`<pkg>@<version>` の形でバージョンを固定します (MUST)。`@latest` やバージョン無指定は MUST NOT です。
- **技術スタック**: バックエンド = Bun / Hono / Drizzle ORM / PostgreSQL 18、フロントエンド = React 19 / Vite / Tailwind CSS 4、認証 = better-auth、インフラ = Google Cloud (Cloud Run) / Cloudflare Pages / CDK Terrain (cdktn)。
- **`.jules/` `.Jules/` はコミット禁止**: AI エージェントの作業用ディレクトリで、`.gitignore` と pre-commit の対象外設定で除外しています。PR に混入した場合は内容を修正するのではなく `git rm` で削除してください。
- **GitHub Models の再導入は禁止**: 2026-07-30 に提供終了済みです。推論 API 自体が存在しないため、エンドポイントを差し替えても復旧しません。依存していたワークフロー 23 本は撤去済みです。
- **GitHub Agentic Workflows (`gh-aw`) の再導入は禁止**: `copilot` エンジンが GitHub Copilot の premium request を消費する有料サービスであり、本ポリシーと両立しないため撤去済みです。`gh aw compile` で再生成すると課金と CI 失敗が復活します。
- **ローカル LLM (Ollama 等) の再導入は禁止**: runner 上で Ollama を動かしていたワークフロー (PR へコメントを投稿する 4 本と Issue トリアージ) は 2026-10 に撤去済みです ([#959](https://github.com/genzouw/toique/pull/959) / [#960](https://github.com/genzouw/toique/pull/960))。その後に同種の構成を持ち込んだ [#961](https://github.com/genzouw/toique/pull/961) もクローズ済みです。§1.1 のとおり、API キー不要・完全無料であっても MUST NOT です。
- **AI コードレビューは追加不要**: CodeRabbit (`.coderabbit.yaml`) が稼働中です。API キーを使う追加の AI コードレビュー Action は MUST NOT です。
- **Qodo Merge (旧 PR-Agent) の導入は禁止**: 恒久的な無料プランが存在しません (公式料金ページの FAQ に "We don't offer a permanent free tier" と明記)。無料で使えるのは 14 日間のトライアルか、審査制の [Qodo for Open Source](https://docs.qodo.ai/open-source-program) (公開リポジトリかつ **star 200 以上**、または Organization 内に star 200 以上の公開リポジトリが 1 つ以上) のみで、本リポジトリは条件未達です。未使用のまま残っていた `.pr_agent.toml` は 2026-09 に削除済みです。自己ホスト版の `The-PR-Agent/pr-agent` Action は LLM の API キー (`OPENAI_KEY` 等) を必須とするため、こちらも §1.1 により MUST NOT です。
- **AI トレンド調査のワークフローは撤去済み**: 生成 AI の話題を Web 検索して Issue にコメントする `scheduled-ai-trends.yml` / `ai-research.yml` は、2026-11 に撤去しました。本リポジトリで行う作業ではないうえ、検索に使っていた `ddgs` (DuckDuckGo) は結果が安定せず (ローカルでも `backend=auto` で 24 回中 11 回の成功にとどまる)、CI では導入から一度も成功していませんでした ([#1044](https://github.com/genzouw/toique/issues/1044))。同種のワークフローを再導入しないでください。
- **セキュリティスキャンは追加不要**: gitleaks / TruffleHog / secretlint / detect-secrets / CodeQL / Trivy / OSV-Scanner / zizmor / Scorecard / SBOM が既に稼働しています。GitGuardian / Snyk 等の追加 SaaS は不要です。
- **Lint も追加不要**: actionlint / markdownlint-cli2 / lychee (リンク切れ検出) / hadolint / ShellCheck / typos / knip / commitlint / Squawk (マイグレーション SQL) が既に稼働しています。
- **ローカル検証**: `bun run --cwd backend lint` / `bun run --cwd frontend lint` / 各 `typecheck` / `bun run test` が通ることを確認してください。
- **frontend の型検査には backend の依存が必要**: frontend の `typecheck` は、先に backend のルート定義から API のレスポンスの型 (`backend/rpc-types/`、コミット対象外) を生成します。先に `bun install --cwd backend` を実行してください。`backend/src/` の変更をコミットすると pre-commit が frontend の `typecheck` を実行するため、backend だけを変更する場合も `bun install --cwd frontend` が必要です。frontend の `build` は型を検査しないため、`build` の成功を型検査の代わりにしないでください。レスポンスの型を共有するルートは、メソッドチェーンで定義します (`backend/src/rpc-types.ts`)。
- **トピックブランチ必須**: `main` への直接コミットは行わず、必ずトピックブランチを切って PR を作成してください。
- **Jules のスケジュール実行ペルソナ (Palette / Bolt / Sentinel)**: プロンプトは Jules の Web UI 側にあり、リポジトリからは変更できません。ペルソナを追加・変更するときは、プロンプトに「PR タイトルは Conventional Commits に従う」ことを明記し、あわせて `scripts/normalize-pr-title.mjs` の `PERSONA_TYPES` に「ペルソナ名 → type」の対応を追記してください。

## 8. 過去のポリシー違反 PR の参考

本ポリシー違反としてクローズ済みの代表例は [`.github/AI_AUTOMATION_SETUP.md`](.github/AI_AUTOMATION_SETUP.md) 第5節にあります。エージェントは類似の PR を作成しないでください。

## 9. 関連ドキュメント

- [`.github/AI_AUTOMATION_SETUP.md`](.github/AI_AUTOMATION_SETUP.md) — AI / 自動化の導入手順と、無料方針の背景 (第5節)
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — コントリビューションガイド
- [`SECURITY.md`](SECURITY.md) — セキュリティポリシー
- [`.github/copilot-instructions.md`](.github/copilot-instructions.md) — GitHub Copilot 向け指示
- [`.cursorrules`](.cursorrules) / [`.clinerules`](.clinerules) / [`.windsurfrules`](.windsurfrules) — 各エージェント向け指示

## 10. 本ポリシーの適用範囲

本ポリシーは [@genzouw](https://github.com/genzouw) が公開しているすべての公開リポジトリに共通で適用されます。
