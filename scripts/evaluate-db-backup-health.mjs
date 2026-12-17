#!/usr/bin/env node
/**
 * db-backup-health-check.yml の判定ロジック。
 *
 * ワークフローは schedule / workflow_dispatch でしか動かないため、判定を inline の
 * bash に書くと PR の CI では一度も実行されず、回帰テストも持てない。判定を純関数として
 * 切り出し、`scripts/evaluate-db-backup-health.test.mjs` を `ci.yml` で実行する。
 * `gcloud` の呼び出しと Issue の作成はワークフロー側に残す。
 *
 * 判定は許可リスト方式にする。「最新の実行が最近に始まり、Completed が True で成功した」
 * 場合だけを正常とし、それ以外 (失敗・長時間の実行中・実行の欠落・想定外の形の入力) は
 * すべて異常にする。失敗時の JSON の形を推測して異常を列挙すると、推測が外れたときに
 * 失敗を見逃すため。
 *
 * 異常の種類:
 *   - no_execution:  実行が 1 件も無い (実行の一覧が空、または配列でない)
 *   - malformed:     最新の実行の時刻を読めない、または now が不正
 *   - stale:         最新の実行の開始が maxAgeHours より古い (Scheduler が起動できなかった等)
 *   - failed:        最新の実行が失敗した、または成功を確認できない
 *   - running_too_long: 最新の実行が runningTimeoutHours を超えても完了していない
 *
 * CLI (ワークフローからの呼び出し):
 *   stdin:  {"executions": [...], "now": "2026-12-17T20:07:00Z", "maxAgeHours": 12, "runningTimeoutHours": 1}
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
 * 開始が最新の実行を返す。開始時刻を読めない実行が 1 件でもあれば null。
 * @param {unknown[]} executions
 */
function latestExecution(executions) {
  const dated = executions.map((e) => ({
    execution: e,
    startedMs: Date.parse(e?.metadata?.creationTimestamp),
  }));
  if (dated.some((d) => Number.isNaN(d.startedMs))) return null;
  return dated.reduce((a, b) => (b.startedMs > a.startedMs ? b : a));
}

function summarize({ execution, startedMs }, ageHours) {
  return {
    name: execution?.metadata?.name ?? '',
    startedAt: new Date(startedMs).toISOString(),
    state: executionState(execution),
    ageHours: Math.round(ageHours * 10) / 10,
  };
}

// 以下の 3 つは、異常なら理由を、正常なら null を返す。stale の境界を丸めた値でなく
// 元の経過時間で判定するため、`ctx.ageHours` は丸めない値を受け取る。
function staleReason(ctx) {
  if (!(ctx.ageHours > ctx.maxAgeHours)) return null;
  return {
    code: 'stale',
    message: `最新の実行の開始が ${ctx.latest.ageHours} 時間前で、${ctx.maxAgeHours} 時間より古いです。Cloud Scheduler が起動できていない可能性があります`,
  };
}

function failedReason(ctx) {
  if (ctx.latest.state !== 'failed') return null;
  return {
    code: 'failed',
    message: '最新の実行が失敗した、または成功を確認できません',
  };
}

function runningTooLongReason(ctx) {
  if (ctx.latest.state !== 'running') return null;
  if (!(ctx.ageHours > ctx.runningTimeoutHours)) return null;
  return {
    code: 'running_too_long',
    message: `最新の実行が ${ctx.latest.ageHours} 時間たっても完了していません (上限 ${ctx.runningTimeoutHours} 時間)`,
  };
}

function reasonsFor(ctx) {
  return [staleReason, failedReason, runningTooLongReason]
    .map((check) => check(ctx))
    .filter((reason) => reason !== null);
}

function inputProblem(now, nowMs, executions) {
  if (Number.isNaN(nowMs)) {
    return problemResult('malformed', `判定時刻を読めません: ${String(now)}`);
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
 */
export function evaluateDbBackupHealth({
  executions,
  now,
  maxAgeHours,
  runningTimeoutHours,
}) {
  const nowMs = Date.parse(now);
  const invalid = inputProblem(now, nowMs, executions);
  if (invalid !== null) return invalid;

  const found = latestExecution(executions);
  if (found === null) {
    return problemResult(
      'malformed',
      '実行の開始時刻 (creationTimestamp) を読めない実行があります',
    );
  }

  const ageHours = (nowMs - found.startedMs) / HOUR_MS;
  const latest = summarize(found, ageHours);
  const reasons = reasonsFor({
    ageHours,
    latest,
    maxAgeHours,
    runningTimeoutHours,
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
