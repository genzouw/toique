# 本番のエラーをメールで受け取る

本番のバックエンドで起きた失敗を、Google Cloud の Error Reporting からメールで受け取るための設定と、通知が届いた後の対応をまとめる。
Error Reporting は、同じ原因の失敗を 1 つのグループにまとめ、新しいグループができたときに通知する。

```text
logger.error() → Cloud Run の stderr（1 行の JSON） → Cloud Logging → Error Reporting → メール
```

## 通知されるのは、新しい失敗と再発だけ

通知が届くのは、次の 2 つの場合である（[公式ドキュメント](https://docs.cloud.google.com/error-reporting/docs/notifications)）。

- 既存のグループに当てはまらない失敗が起きたとき
- **解決済み**（Resolved）にしたグループの失敗が、もう一度起きたとき

ただし、グループを解決済みにしてから 5 分間は、そのグループの通知が一時停止される。

**未解決**（Open）のままのグループで同じ失敗が続いても、2 回目以降は通知されない。
通知は 1 プロジェクトあたり 60 分に 20 件までで、超えると 6 時間止まる。
DB に接続できないときは多くの処理が一斉に失敗し、グループの数だけ通知が届くため、この上限に達することがある。

## 失敗は、発生箇所か処理名でグループに分かれる

グループの分け方は、`backend/src/lib/logger.ts` が例外のスタックトレースを見て決める。

| 失敗                                                                 | グループを分ける値       | 例                                                                        |
| -------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------- |
| スタックトレースに、アプリのファイルがある（プログラムの不具合など） | 例外の型と発生箇所       | `TypeError` と `dist/lib/line/event-handler.js`                           |
| スタックトレースに、アプリのファイルが無い（DB の失敗など）          | メッセージ、処理名、原因 | `line-webhook/message ECONNREFUSED`、`GET /api/v1/forms/:id ECONNREFUSED` |
| 例外を伴わない                                                       | メッセージと処理名       | `[line-webhook] invalid payload`                                          |

DB の失敗を処理名で分けるのは、スタックトレースにライブラリのファイルしか残らないためである。
発生箇所で分けると、別々の処理の失敗が 1 つのグループになり、2 件目以降が通知されない。

`logger.error()` の呼び出しを増やすときは、`{ operation: '処理名', err }` を渡す。
`operation` に ID のような毎回変わる値を入れると、失敗のたびに新しいグループができる。

## 通知を設定する

前提: 設定する人に、対象のプロジェクトの次のロールがあること。

- `roles/errorreporting.user`（通知の設定）
- `roles/monitoring.editor`（API の有効化と通知チャネルの作成）
- `roles/logging.logWriter`（確認用のエラーの登録）

1. Error Reporting の API を有効にする。

   ```bash
   gcloud services enable clouderrorreporting.googleapis.com --project=<GCP_PROJECT_ID>
   ```

2. メールの通知チャネルを作る。

   ```bash
   gcloud beta monitoring channels create --project=<GCP_PROJECT_ID> --type=email \
     --display-name="運用担当のメール" \
     --channel-labels=email_address=<運用担当のメールアドレス>
   ```

3. [Error Reporting](https://console.cloud.google.com/errors) を開き、**通知を構成**（Configure notifications）を選ぶ。
4. **通知チャンネル**で手順 2 のチャネルを選び、**OK**、**保存**の順に押す。
5. 画面を読み直して**通知を構成**をもう一度開き、チャネルが選ばれたままになっていることを確かめる。保存しても、完了の表示は出ない。

受信先のメールアドレスは、このリポジトリに書かない（公開リポジトリのため）。

## 通知が届くことを確かめる

前提: 「通知を設定する」が完了していること。

次のコマンドは、確認用のエラーを 1 件登録する。
本番のサービスには影響しない。

```bash
gcloud logging write error-notification-test \
  "{\"@type\":\"type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent\",\"message\":\"notification test $(date +%s)\",\"serviceContext\":{\"service\":\"notification-test\"},\"context\":{\"reportLocation\":{\"functionName\":\"notification-test $(date +%s)\"}}}" \
  --payload-type=json --severity=ERROR --project=<GCP_PROJECT_ID>
```

1. Error Reporting の画面に、`notification-test` のグループが表示されることを確かめる。
2. 運用担当のメールに、件名が `New error in` で始まる通知が届くことを確かめる。
   通知の設定を保存した直後に登録したエラーは、通知されないことがある。
   届かなければ、10 分ほど置いてから、もう一度コマンドを実行する。
3. 確認用のグループを**解決済み**にする。

## 通知が届いた後は、対応を終えたグループを解決済みにする

前提: 対応する人に、対象のプロジェクトの次のロールがあること。

- `roles/errorreporting.user`（グループの確認と、解決済みへの変更）
- `roles/logging.viewer`（ログの閲覧）

1. [Error Reporting](https://console.cloud.google.com/errors) で、通知されたグループを開く。
2. グループのログを Cloud Logging で開き、`jsonPayload.args` で例外の内容を確かめる。DB の失敗のスタックトレースも、ここに残る。
3. 原因を直してデプロイした後、グループを**解決済み**にする。**未解決**のままにすると、再発しても通知されない。

グループを**ミュート**（Muted）にしない。
ミュートしたグループの失敗は、通知だけでなく Error Reporting への記録も止まる（[公式ドキュメント](https://docs.cloud.google.com/error-reporting/docs/managing-errors)）。

新しいリビジョンは、トラフィックを受ける前に `/health` などで検査される。
この検査で起きた失敗のうち、アプリが `logger.error()` で記録したものは通知される。
CORS の検査の失敗のようにアプリがログに残さないものは通知されないため、GitHub Actions の実行結果で確かめる。
どのリビジョンで起きたかは、グループに表示されるバージョン（`K_REVISION` の値）で見分ける。

## 通知を止める

Error Reporting の**通知を構成**で、チャネルの選択を外して保存する。
