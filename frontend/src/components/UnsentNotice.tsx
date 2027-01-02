/**
 * LINE の利用者が送信を取り消して、消去した内容の代わりに表示する文言。
 * 回答の CSV（backend/src/routes/submissions.ts の UNSENT_ANSWER_TEXT）も同じ文言にする。
 */
export default function UnsentNotice() {
  return <span className="text-slate-400">送信が取り消されました</span>;
}
