import type { FaqArticle } from './index';

const articles: FaqArticle[] = [
  {
    slug: 'data-where-to-check',
    category: 'data',
    question: '受信したデータはどこで確認できますか？',
    answerParagraphs: [
      '対話フォームを通じて受信した問い合わせは、管理画面の「フォーム回答」画面でご確認いただけます。受信日時・フォーム名・ステータス・回答内容が一覧で表示されます。画面に表示するのは最新 100 件です。それより古い回答は、フォームごとの CSV エクスポートでご確認ください。',
      'フォームを介さない LINE メッセージ（あいさつ・画像など）や postback などのイベントは、「受信メッセージ」画面でご確認いただけます。受信時刻・イベント・メッセージ種別・テキストが一覧で表示されます。表示するのは最新 100 件です。',
      '画像の中身は Toique の管理画面では表示できません。LINE 公式アカウントの管理画面（LINE Official Account Manager）のチャットでご確認ください。チャットを使うには、事前に応答設定でオンにしてください。',
    ],
    relatedSlugs: ['data-csv-encoding', 'data-retention'],
    updatedAt: '2026-12-15',
  },
  {
    slug: 'data-csv-encoding',
    category: 'data',
    question: 'CSV エクスポートの文字コードは？',
    answerParagraphs: [
      'CSV エクスポートは UTF-8（BOM 付き）で出力されます。Microsoft Excel でもそのままダブルクリックで開いた際に文字化けせず日本語が表示されます。',
      'カラムにはフォームスキーマで定義した field 名がそのまま使われ、日本語のフィールド名も正しく出力されます。',
      'Google Sheets や Numbers など他の表計算ソフトでもインポート可能です。',
    ],
    relatedSlugs: ['data-where-to-check', 'data-retention'],
    updatedAt: '2026-04-23',
  },
  {
    slug: 'data-retention',
    category: 'data',
    question: 'データの保存期間は？',
    answerParagraphs: [
      '現在は受信した問い合わせ・メッセージの自動削除は行っておりません。組織（テナント）が存続する限り、データは継続して保存されます。',
      '管理画面から問い合わせ・メッセージを 1 件ずつ削除する機能はありません。フォームを削除すると、そのフォームの問い合わせは削除されますが、LINE で受信したメッセージ（フォームへの回答として送られた内容を含む）は残ります。LINE チャネルを削除すると、そのチャネルのフォーム・問い合わせ・受信メッセージがまとめて削除されます。',
      '一括削除や保存期間の上限設定などのデータライフサイクル管理機能は、今後のアップデートで対応予定です。',
      'LINE の利用者がメッセージの送信を取り消した場合は、そのメッセージの本文（テキストや位置情報などの内容）を消去し、管理画面には「送信が取り消されました」と表示します。受信した日時の記録は残ります。',
      '取り消されたメッセージがフォームの自由入力の回答だった場合は、受付の完了後でもその項目の内容を消去し、フォーム回答の一覧と CSV に「送信が取り消されました」と表示します。選択肢の回答と、2027 年 1 月にこの仕組みを導入する前に送られた回答は消去されません。ダウンロード済みの CSV の内容も変わりません。',
    ],
    relatedSlugs: ['data-where-to-check', 'security-personal-info'],
    updatedAt: '2027-01-02',
  },
  {
    slug: 'data-reply-via-line',
    category: 'data',
    question: '問い合わせに対して LINE で返信できますか？',
    answerParagraphs: [
      '管理画面から個別のユーザーに LINE メッセージを送信する機能は現在開発中です。現時点では、LINE 公式アカウントの管理画面（LINE Official Account Manager）から個別チャットで返信していただく運用をお願いしています。チャットを使うには、事前に応答設定でオンにしてください。',
      'Toique はフォーム受信後の自動応答メッセージ（「ありがとうございました」等の完了メッセージ）には既に対応しています。',
      '双方向のチャット機能は今後のロードマップに含まれています。',
    ],
    relatedSlugs: ['data-notifications', 'data-where-to-check'],
    updatedAt: '2026-12-15',
  },
  {
    slug: 'data-notifications',
    category: 'data',
    question: 'Slack や Gmail に通知できますか？',
    answerParagraphs: [
      '現時点では Slack や Gmail への直接通知機能は提供しておりませんが、今後のアップデートで Webhook 連携・メール通知機能を追加予定です。',
      '暫定対応として、管理画面を定期的に確認する運用、または「フォーム回答」画面から CSV を定期的に手動でエクスポートする運用をおすすめしています。',
      '特に緊急度の高い問い合わせ通知が必要な場合は、ご要望をお問い合わせフォームからお知らせください。優先的に開発を検討します。',
    ],
    relatedSlugs: ['data-reply-via-line', 'data-where-to-check'],
    updatedAt: '2026-12-15',
  },
];

export default articles;
