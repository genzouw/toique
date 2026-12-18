#!/usr/bin/env node
/**
 * db-backup-health-check.yml の判定ロジック。
 *
 * ワークフローは schedule / workflow_dispatch でしか動かないため、判定を inline の
 * bash に書くと PR の CI では一度も実行されず、回帰テストも持てない。判定を純関数として
 * 切り出し、`scripts/evaluate-db-backup-health.test.mjs` を `ci.yml` で実行する。
 * `gcloud` の呼び出しと Issue の作成はワークフロー側に残す。
 *
 * 実行の状態は許可リスト方式で判定する。Completed が True で成功したタスクがある実行だけを
 * 成功とし、完了したのに成功を確認できない実行は失敗にする。失敗時の JSON の形を推測して
 * 異常を列挙すると、推測が外れたときに失敗を見逃すため。
 * 正常とするのは、下の「異常の種類」のどれにも当たらない場合だけ。
 *
 * 異常の種類:
 *   - no_execution:  実行が 1 件も無い (実行の一覧が空、または配列でない)
 *   - malformed:     開始時刻を読めない実行がある、または now か lookbackHours が不正
 *   - stale:         最新の実行の開始が maxAgeHours より古い (Scheduler が起動できなかった等)
 *   - failed:        直近 lookbackHours の実行が失敗した、または成功を確認できない
 *   - running_too_long: 直近 lookbackHours の実行が runningTimeoutHours を超えても完了していない
 *   - gap:           直近 lookbackHours の中で、実行の間隔が maxAgeHours より空いた (前日の欠落)
 *
 * `failed` と `running_too_long` は最新の実行だけでなく、直近 lookbackHours の全ての実行を見る。
 * チェックの起動が約 22 時間以上遅れると、判定の前に次の実行が始まり、最新の 1 件だけを
 * 見る判定では前日の欠落や失敗が見えなくなるため。
 *
 * CLI (ワークフローからの呼び出し):
 *   stdin:  {"executions": [...], "now": "2026-12-17T20:07:00Z", "maxAgeHours": 25, "runningTimeoutHours": 1, "lookbackHours": 48}
 *   stdout: {"problem": boolean, "reasons": [{"code": string, "message": string}], "latest": {...} | null}
 *   `latest` には名前・開始時刻・状態だけを入れる。公開リポジトリの Actions ログと Issue に
 *   載るため、`logUri` (プロジェクト ID を含む) などの元の JSON は出さない。
 */

const HOUR_MS = 60 * 60 * 1000;

const statusOf = (execution) => execution?.status ?? {};
const countOf = (value) => Number(value ?? 0);

function completedCondition(status) {
  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  return conditions.find((c) => c?.type === 'Completed');
}

function isSucceeded(completed, status) {
  return (
    completed?.status === 'True' &&
    countOf(status.succeededCount) >= 1 &&
    !(countOf(status.failedCount) > 0)
  );
}

function isFailed(completed, status) {
  return completed?.status === 'False' || countOf(status.failedCount) > 0;
}

/**
 * 実行の状態を、許可リスト方式で 3 つに分ける。
 * 判定の分岐は fallow の CRAP (複雑度とカバレッジから求めるリスク) を抑えるため、
 * 1 つの条件ごとに小さな関数へ分けている。
 * @param {object} execution
 * @returns {'succeeded' | 'failed' | 'running'}
 */
export function executionState(execution) {
  const status = statusOf(execution);
  const completed = completedCondition(status);

  if (isSucceeded(completed, status)) return 'succeeded';
  if (isFailed(completed, status)) return 'failed';
  // 完了を示す条件も、完了時刻も無ければ実行中。完了時刻だけがあって成功を確認できない
  // 実行は、成功と見なさず失敗側に倒す。
  return status.completionTime ? 'failed' : 'running';
}

function problemResult(code, message) {
  return { problem: true, reasons: [{ code, message }], latest: null };
}

/**
 * 開始の新しい順に並べた実行を返す。開始時刻を読めない実行が 1 件でもあれば null。
 * @param {unknown[]} executions
 */
function datedExecutions(executions) {
  const dated = executions.map((e) => ({
    execution: e,
    startedMs: Date.parse(e?.metadata?.creationTimestamp),
  }));
  if (dated.some((d) => Number.isNaN(d.startedMs))) return null;
  return dated.sort((a, b) => b.startedMs - a.startedMs);
}

const isInWindow = (ctx, d) =>
  ctx.nowMs - d.startedMs <= ctx.lookbackHours * HOUR_MS;
const hoursBetween = (laterMs, earlierMs) => (laterMs - earlierMs) / HOUR_MS;
const roundHours = (hours) => Math.round(hours * 10) / 10;

function summarize({ execution, startedMs }, ageHours) {
  return {
    name: execution?.metadata?.name ?? '',
    startedAt: new Date(startedMs).toISOString(),
    state: executionState(execution),
    ageHours: roundHours(ageHours),
  };
}

// 以下の *Reason 関数は、異常なら理由を、正常なら null を返す。stale の境界を丸めた値でなく
// 元の経過時間で判定するため、`ctx.ageHours` は丸めない値を受け取る。
function staleReason(ctx) {
  if (!(ctx.ageHours > ctx.maxAgeHours)) return null;
  return {
    code: 'stale',
    message: `最新の実行の開始が ${ctx.latest.ageHours} 時間前で、${ctx.maxAgeHours} 時間より古いです。Cloud Scheduler が起動できていない可能性があります`,
  };
}

function failedReason(ctx) {
  const failed = ctx.window.filter(
    (d) => executionState(d.execution) === 'failed',
  );
  if (failed.length === 0) return null;
  const names = failed.map((d) => d.execution?.metadata?.name ?? '').join(', ');
  return {
    code: 'failed',
    message: `直近 ${ctx.lookbackHours} 時間に失敗した、または成功を確認できない実行が ${failed.length} 件あります (${names})`,
  };
}

function runningTooLongReason(ctx) {
  const stuck = ctx.window.filter(
    (d) =>
      executionState(d.execution) === 'running' &&
      hoursBetween(ctx.nowMs, d.startedMs) > ctx.runningTimeoutHours,
  );
  if (stuck.length === 0) return null;
  const names = stuck.map((d) => d.execution?.metadata?.name ?? '').join(', ');
  return {
    code: 'running_too_long',
    message: `${ctx.runningTimeoutHours} 時間を超えても完了していない実行があります (${names})`,
  };
}

// 新しい順の実行のうち、直近 lookbackHours に始まったものとその 1 つ前との間隔を調べる。
// 窓の外の 1 つ前も数えるのは、窓の先頭の実行の前に欠落があるかを見るため。
function gapReason(ctx) {
  const gaps = [];
  ctx.dated.forEach((d, i) => {
    const previous = ctx.dated[i + 1];
    if (!previous || !isInWindow(ctx, d)) return;
    const hours = hoursBetween(d.startedMs, previous.startedMs);
    if (hours > ctx.maxAgeHours) {
      gaps.push(
        `${new Date(previous.startedMs).toISOString()} から ${new Date(d.startedMs).toISOString()} まで ${roundHours(hours)} 時間`,
      );
    }
  });
  if (gaps.length === 0) return null;
  return {
    code: 'gap',
    message: `直近 ${ctx.lookbackHours} 時間に、実行の間隔が ${ctx.maxAgeHours} 時間より空いた箇所があります (${gaps.join('; ')})。Cloud Scheduler が起動できなかった日がある可能性があります`,
  };
}

function reasonsFor(ctx) {
  return [staleReason, failedReason, runningTooLongReason, gapReason]
    .map((check) => check(ctx))
    .filter((reason) => reason !== null);
}

function inputProblem(now, nowMs, executions, lookbackHours) {
  if (Number.isNaN(nowMs)) {
    return problemResult('malformed', `判定時刻を読めません: ${String(now)}`);
  }
  if (!Number.isFinite(lookbackHours) || lookbackHours <= 0) {
    return problemResult(
      'malformed',
      `lookbackHours を読めません: ${String(lookbackHours)}`,
    );
  }
  if (!Array.isArray(executions) || executions.length === 0) {
    return problemResult(
      'no_execution',
      'db-backup の実行が 1 件も見つかりません',
    );
  }
  return null;
}

/**
 * @param {object} input
 * @param {unknown} input.executions `gcloud run jobs executions list --format=json` の出力
 * @param {string} input.now 判定時刻 (ISO 8601)
 * @param {number} input.maxAgeHours 最新の実行の開始がこの時間より古ければ stale
 * @param {number} input.runningTimeoutHours 未完了のまま、この時間を超えたら running_too_long
 * @param {number} input.lookbackHours failed / running_too_long / gap を調べる範囲 (判定時刻から遡る時間)
 */
export function evaluateDbBackupHealth({
  executions,
  now,
  maxAgeHours,
  runningTimeoutHours,
  lookbackHours,
}) {
  const nowMs = Date.parse(now);
  const invalid = inputProblem(now, nowMs, executions, lookbackHours);
  if (invalid !== null) return invalid;

  const dated = datedExecutions(executions);
  if (dated === null) {
    return problemResult(
      'malformed',
      '実行の開始時刻 (creationTimestamp) を読めない実行があります',
    );
  }

  const ageHours = hoursBetween(nowMs, dated[0].startedMs);
  const latest = summarize(dated[0], ageHours);
  const ctx = {
    ageHours,
    latest,
    dated,
    nowMs,
    maxAgeHours,
    runningTimeoutHours,
    lookbackHours,
  };
  const reasons = reasonsFor({
    ...ctx,
    window: dated.filter((d) => isInWindow(ctx, d)),
  });
  return { problem: reasons.length > 0, reasons, latest };
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  process.stdout.write(
    `${JSON.stringify(evaluateDbBackupHealth(JSON.parse(raw)))}\n`,
  );
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  await main();
}
