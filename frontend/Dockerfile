# ビルドコンテキスト: リポジトリルート
#
# 用途: ローカル開発 (dev) と CI チェック (ci-check) のみ。
# 本番配信は Cloudflare Pages を利用しており、Docker イメージとしてはデプロイしない
# ため production ステージは設けていない。本番化が必要になった場合は backend/Dockerfile
# 同様に production / USER bun ステージを追加する想定。
#
# Bun バージョンは backend/Dockerfile および `.github/workflows/deploy.yml` の
# `setup-bun` と揃える。
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS base
WORKDIR /app
COPY frontend/package.json frontend/bun.lock ./
RUN --mount=type=cache,target=/root/.bun,sharing=locked bun install --frozen-lockfile
COPY frontend/ .
COPY .prettierrc .
# テストが料金と上限の表示を backend の値と突き合わせるために読む。
# /app/src から ../../backend で参照する位置に置く。
COPY backend/src/lib/plan-config.ts /backend/src/lib/

# jsdom は Node を前提とし、Bun 内蔵の undici 代替実装では vitest の起動に失敗する。
# oven/bun イメージの node は Bun への代替のため、dev と ci-check には本物の Node を入れる。
# Node が動的リンクする libatomic は oven/bun イメージに無いため、あわせてコピーする。
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS node

# ローカル開発用
FROM base AS dev
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/lib/libatomic.so.1 /usr/lib/
# Vite と Vitest は設定の一時ファイルやキャッシュを /app と node_modules に書くため、
# この 2 つのディレクトリ自体は bun ユーザーの所有にする (配下は変えない)。
RUN chown bun:bun /app /app/node_modules
# oven/bun イメージに含まれる非 root 'bun' ユーザーで実行する (Trivy DS-0002 対応)。
# CI 用の ci-check ステージは vitest 等のキャッシュ書き込みに root 権限が必要なため
# 非 root 化しない。本番化された際は backend/Dockerfile 同様の production / USER bun
# ステージを別途追加する想定。
USER bun
EXPOSE 5173
# vite dev server (0.0.0.0:5173 で listen。`package.json` の `dev` が --host を付与し、
# `vite.config.ts` でも `server.host: true`) に対する HEALTHCHECK。
# busybox の wget で /index.html を叩くだけの軽量チェック。compose.yml の
# `depends_on: condition: service_healthy` で待てるようにすることと、Trivy DS-0026 対応を兼ねる。
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget --quiet --tries=1 -O /dev/null http://127.0.0.1:5173/ || exit 1
CMD ["bun", "run", "dev"]

# CI: lint + format + build
FROM base AS ci-check
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/lib/libatomic.so.1 /usr/lib/
RUN bun run format:check && bun run lint && bun run test:coverage && bun run build
