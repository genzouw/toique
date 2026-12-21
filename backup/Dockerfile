FROM google/cloud-sdk:alpine@sha256:6d1c3d31b8f635739d161f58ea33ed105ee0f855e1cc832c78a20c3141725460

# apk のバージョン固定 (DL3018) は .hadolint.yaml で抑止している。
RUN apk add --no-cache postgresql-client tzdata

ENV TZ=Asia/Tokyo

WORKDIR /app

COPY backup.sh erase-unsent-messages.sql ./

RUN chmod +x backup.sh

# 非 root ユーザーを作成して実行権限を最小化する (Trivy DS-0002 対応)。
# pg_dump / gsutil の実行に root 権限は不要なため、専用ユーザーで動作させる。
RUN adduser -D -u 1001 backup && chown -R backup:backup /app
USER backup

# Cloud Run Jobs での一回実行 (バッチ) コンテナのため、稼働中サービスを前提とする
# HEALTHCHECK は概念上適用されない。`HEALTHCHECK NONE` でベースイメージから継承し得る
# ヘルスチェックを明示的に無効化しつつ、Trivy DS-0026 (No HEALTHCHECK defined) を解消する。
HEALTHCHECK NONE

CMD ["./backup.sh"]
