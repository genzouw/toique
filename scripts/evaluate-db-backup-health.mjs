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

/**
 * 実行の状態を、許可リスト方式で 3 つに分ける。
 * @param {object} execution
 * @returns {'succeeded' | 'failed' | 'running'}
 */
export function executionState(execution) {
  const status = execution?.status ?? {};
  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  const completed = conditions.find((c) => c?.type === 'Completed');
  const failedCount = Number(status.failedCount ?? 0);
  const succeededCount = Number(status.succeededCount ?? 0);

  if (
    completed?.status === 'True' &&
    succeededCount >= 1 &&
    !(failedCount > 0)
  ) {
    return 'succeeded';
  }
  if (completed?.status === 'False' || failedCount > 0) return 'failed';
  // 完了を示す条件も、完了時刻も無ければ実行中。完了時刻だけがあって成功を確認できない
  // 実行は、成功と見なさず失敗側に倒す。
  if (status.completionTime) return 'failed';
  return 'running';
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
  const reasons = [];
  const add = (code, message) => reasons.push({ code, message });

  if (Number.isNaN(nowMs)) {
    add('malformed', `判定時刻を読めません: ${String(now)}`);
    return { problem: true, reasons, latest: null };
  }
  if (!Array.isArray(executions) || executions.length === 0) {
    add('no_execution', 'db-backup の実行が 1 件も見つかりません');
    return { problem: true, reasons, latest: null };
  }

  const dated = executions.map((e) => ({
    execution: e,
    startedMs: Date.parse(e?.metadata?.creationTimestamp),
  }));
  if (dated.some((d) => Number.isNaN(d.startedMs))) {
    add(
      'malformed',
      '実行の開始時刻 (creationTimestamp) を読めない実行があります',
    );
    return { problem: true, reasons, latest: null };
  }

  const { execution, startedMs } = dated.reduce((a, b) =>
    b.startedMs > a.startedMs ? b : a,
  );
  const state = executionState(execution);
  const ageHours = (nowMs - startedMs) / HOUR_MS;
  const latest = {
    name: execution?.metadata?.name ?? '',
    startedAt: new Date(startedMs).toISOString(),
    state,
    ageHours: Math.round(ageHours * 10) / 10,
  };

  if (ageHours > maxAgeHours) {
    add(
      'stale',
      `最新の実行の開始が ${latest.ageHours} 時間前で、${maxAgeHours} 時間より古いです。Cloud Scheduler が起動できていない可能性があります`,
    );
  }
  if (state === 'failed') {
    add('failed', '最新の実行が失敗した、または成功を確認できません');
  }
  if (state === 'running' && ageHours > runningTimeoutHours) {
    add(
      'running_too_long',
      `最新の実行が ${latest.ageHours} 時間たっても完了していません (上限 ${runningTimeoutHours} 時間)`,
    );
  }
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
