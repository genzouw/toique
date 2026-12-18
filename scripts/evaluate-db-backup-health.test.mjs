import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  evaluateDbBackupHealth,
  executionState,
} from './evaluate-db-backup-health.mjs';

const base = { maxAgeHours: 25, runningTimeoutHours: 1, lookbackHours: 48 };

// 成功した実行。`gcloud run jobs executions list --format=json` の実際の出力から、
// 判定に使う項目だけを残している。
const succeeded = (name, creationTimestamp) => ({
  metadata: { name, creationTimestamp },
  status: {
    completionTime: creationTimestamp,
    conditions: [{ type: 'Completed', status: 'True' }],
    succeededCount: 1,
  },
});
const failed = (name, creationTimestamp) => ({
  metadata: { name, creationTimestamp },
  status: {
    completionTime: creationTimestamp,
    conditions: [{ type: 'Completed', status: 'False' }],
    failedCount: 1,
  },
});
const running = (name, creationTimestamp) => ({
  metadata: { name, creationTimestamp },
  status: { conditions: [{ type: 'Completed', status: 'Unknown' }] },
});

const codes = (result) => result.reasons.map((r) => r.code);

describe('evaluateDbBackupHealth', () => {
  it('最新の実行が最近に始まり成功していれば異常にしない', () => {
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T20:07:00Z',
      executions: [
        succeeded('db-backup-69qc9', '2026-12-17T18:00:02.850350Z'),
        succeeded('db-backup-p7pgp', '2026-12-16T18:00:02.882873Z'),
      ],
    });
    expect(result.problem).toBe(false);
    expect(result.reasons).toEqual([]);
    expect(result.latest).toEqual({
      name: 'db-backup-69qc9',
      startedAt: '2026-12-17T18:00:02.850Z',
      state: 'succeeded',
      ageHours: 2.1,
    });
  });

  it('並びが新しい順でなくても、開始が最新の実行で判定する', () => {
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T20:07:00Z',
      executions: [
        succeeded('db-backup-old', '2026-12-16T18:00:02Z'),
        succeeded('db-backup-new', '2026-12-17T18:00:02Z'),
      ],
    });
    expect(result.problem).toBe(false);
    expect(result.latest.name).toBe('db-backup-new');
  });

  it('Scheduler が起動できず、前日の実行が最新のままなら stale (2026-12-08 の欠落)', () => {
    // 2026-12-08 03:00 JST (= 12-07 18:00Z) の実行が無く、最新は 12-06 18:00Z の実行だった。
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-07T20:07:00Z',
      executions: [
        succeeded('db-backup-qxsp2', '2026-12-06T18:00:02.880072Z'),
        succeeded('db-backup-f7dvq', '2026-12-05T18:00:02.977808Z'),
      ],
    });
    expect(result.problem).toBe(true);
    expect(codes(result)).toEqual(['stale']);
  });

  it('stale の境界: ちょうど maxAgeHours は異常にせず、1 秒超えたら異常にする', () => {
    const executions = [succeeded('db-backup-a', '2026-12-16T19:00:00Z')];
    const atLimit = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T20:00:00Z',
      executions,
    });
    expect(atLimit.problem).toBe(false);
    const over = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T20:00:01Z',
      executions,
    });
    expect(codes(over)).toEqual(['stale']);
  });

  it('最新の実行が失敗していれば failed', () => {
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T20:07:00Z',
      executions: [
        failed('db-backup-bad', '2026-12-17T18:00:02Z'),
        succeeded('db-backup-ok', '2026-12-16T18:00:02Z'),
      ],
    });
    expect(result.problem).toBe(true);
    expect(codes(result)).toEqual(['failed']);
  });

  it('最新の実行が失敗し、かつ古ければ stale と failed の両方を返す', () => {
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-18T20:07:00Z',
      executions: [failed('db-backup-bad', '2026-12-17T18:00:02Z')],
    });
    expect(codes(result)).toEqual(['stale', 'failed']);
  });

  it('実行中が runningTimeoutHours 以内なら異常にしない', () => {
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T18:30:00Z',
      executions: [running('db-backup-now', '2026-12-17T18:00:02Z')],
    });
    expect(result.problem).toBe(false);
    expect(result.latest.state).toBe('running');
  });

  it('実行中のまま runningTimeoutHours を超えたら running_too_long', () => {
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T19:30:00Z',
      executions: [running('db-backup-stuck', '2026-12-17T18:00:02Z')],
    });
    expect(result.problem).toBe(true);
    expect(codes(result)).toEqual(['running_too_long']);
  });

  it('実行が 1 件も無い、または配列でない入力は no_execution', () => {
    for (const executions of [[], null, undefined, {}, 'x']) {
      const result = evaluateDbBackupHealth({
        ...base,
        now: '2026-12-17T20:07:00Z',
        executions,
      });
      expect(result.problem).toBe(true);
      expect(codes(result)).toEqual(['no_execution']);
      expect(result.latest).toBeNull();
    }
  });

  it('開始時刻を読めない実行が 1 件でもあれば malformed (見逃しより誤検知を選ぶ)', () => {
    for (const bad of [
      { metadata: {}, status: {} },
      { metadata: { creationTimestamp: 'yesterday' } },
      null,
    ]) {
      const result = evaluateDbBackupHealth({
        ...base,
        now: '2026-12-17T20:07:00Z',
        executions: [succeeded('db-backup-ok', '2026-12-17T18:00:02Z'), bad],
      });
      expect(result.problem).toBe(true);
      expect(codes(result)).toEqual(['malformed']);
    }
  });

  it('判定時刻が不正なら malformed', () => {
    const result = evaluateDbBackupHealth({
      ...base,
      now: '',
      executions: [succeeded('db-backup-ok', '2026-12-17T18:00:02Z')],
    });
    expect(result.problem).toBe(true);
    expect(codes(result)).toEqual(['malformed']);
  });

  it('結果に logUri など元の JSON の項目を含めない', () => {
    const execution = succeeded('db-backup-ok', '2026-12-17T18:00:02Z');
    execution.status.logUri =
      'https://console.cloud.google.com/?project=secret';
    const result = evaluateDbBackupHealth({
      ...base,
      now: '2026-12-17T20:07:00Z',
      executions: [execution],
    });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});

describe('直近 lookbackHours の実行を見る判定 (schedule の大幅な遅れ)', () => {
  // maxAgeHours 25 / lookbackHours 48 はワークフローの値
  const daily = { maxAgeHours: 25, runningTimeoutHours: 1, lookbackHours: 48 };

  it('判定が次の実行より後になっても、前日の失敗を failed にする', () => {
    // 12-07 18:00Z の実行が失敗し、チェックが 12-08 18:30Z まで遅れて、12-08 18:00Z の成功が最新になった
    const result = evaluateDbBackupHealth({
      ...daily,
      now: '2026-12-08T18:30:00Z',
      executions: [
        succeeded('db-backup-new', '2026-12-08T18:00:02Z'),
        failed('db-backup-bad', '2026-12-07T18:00:02Z'),
        succeeded('db-backup-old', '2026-12-06T18:00:02Z'),
      ],
    });
    expect(result.problem).toBe(true);
    expect(codes(result)).toEqual(['failed']);
    expect(result.reasons[0].message).toContain('db-backup-bad');
  });

  it('判定が次の実行より後になっても、前日の欠落を gap にする', () => {
    // 12-07 18:00Z の実行が無く、チェックが 12-08 18:30Z まで遅れた
    const result = evaluateDbBackupHealth({
      ...daily,
      now: '2026-12-08T18:30:00Z',
      executions: [
        succeeded('db-backup-new', '2026-12-08T18:00:02Z'),
        succeeded('db-backup-old', '2026-12-06T18:00:02Z'),
      ],
    });
    expect(result.problem).toBe(true);
    expect(codes(result)).toEqual(['gap']);
  });

  it('毎日の実行が揃っていれば、遅れたチェックでも異常にしない', () => {
    const result = evaluateDbBackupHealth({
      ...daily,
      now: '2026-12-08T18:30:00Z',
      executions: [
        succeeded('a', '2026-12-08T18:00:02Z'),
        succeeded('b', '2026-12-07T18:00:02Z'),
        succeeded('c', '2026-12-06T18:00:02Z'),
      ],
    });
    expect(result.problem).toBe(false);
  });

  it('窓の先頭の実行の前に欠落があれば gap にする (窓の外の 1 つ前と比べる)', () => {
    // 12-06 18:00Z の実行は窓 (12-06 18:30Z 以降) の外。12-07 18:00Z との間は 24 時間で正常。
    // 12-07 の実行が 12-05 18:00Z の次に来た場合は 48 時間空いている。
    const result = evaluateDbBackupHealth({
      ...daily,
      now: '2026-12-08T18:30:00Z',
      executions: [
        succeeded('a', '2026-12-08T18:00:02Z'),
        succeeded('b', '2026-12-07T18:00:02Z'),
        succeeded('c', '2026-12-05T18:00:02Z'),
      ],
    });
    expect(codes(result)).toEqual(['gap']);
  });

  it('gap の境界: 間隔がちょうど maxAgeHours なら異常にしない', () => {
    const executions = [
      succeeded('a', '2026-12-08T19:00:00Z'),
      succeeded('b', '2026-12-07T18:00:00Z'),
    ];
    expect(
      evaluateDbBackupHealth({
        ...daily,
        now: '2026-12-08T19:30:00Z',
        executions,
      }).problem,
    ).toBe(false);
    executions[0] = succeeded('a', '2026-12-08T19:00:01Z');
    expect(
      codes(
        evaluateDbBackupHealth({
          ...daily,
          now: '2026-12-08T19:30:00Z',
          executions,
        }),
      ),
    ).toEqual(['gap']);
  });

  it('窓の境界: lookbackHours より古い失敗は見ない', () => {
    const executions = [
      succeeded('a', '2026-12-08T18:00:00Z'),
      succeeded('b', '2026-12-07T18:00:00Z'),
      failed('old-bad', '2026-12-06T18:00:00Z'),
    ];
    const at = (now) => evaluateDbBackupHealth({ ...daily, now, executions });
    expect(codes(at('2026-12-08T18:00:00Z'))).toEqual(['failed']);
    expect(at('2026-12-08T18:00:01Z').problem).toBe(false);
  });

  it('最新でない実行が runningTimeoutHours を超えて未完了なら running_too_long', () => {
    const result = evaluateDbBackupHealth({
      ...daily,
      now: '2026-12-08T18:30:00Z',
      executions: [
        succeeded('a', '2026-12-08T18:00:02Z'),
        running('stuck', '2026-12-07T18:00:02Z'),
      ],
    });
    expect(codes(result)).toEqual(['running_too_long']);
  });

  it('lookbackHours が無い・0 以下・数値でないなら malformed', () => {
    for (const lookbackHours of [undefined, 0, -1, 'x', null]) {
      const result = evaluateDbBackupHealth({
        ...daily,
        lookbackHours,
        now: '2026-12-08T18:30:00Z',
        executions: [succeeded('a', '2026-12-08T18:00:02Z')],
      });
      expect(codes(result)).toEqual(['malformed']);
    }
  });
});

describe('ワークフローの MAX_AGE_HOURS', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/db-backup-health-check.yml', import.meta.url),
    'utf8',
  );
  const maxAgeHours = Number(
    workflow.match(/^ {2}MAX_AGE_HOURS: (\d+)$/m)?.[1],
  );
  const evaluateAt = (now) =>
    evaluateDbBackupHealth({
      ...base,
      maxAgeHours,
      now,
      executions: [succeeded('db-backup-ok', '2026-12-06T18:00:02Z')],
    });

  // schedule の遅れや手動実行で、チェックは次の db-backup の直前まで後ろにずれうる
  it('LOOKBACK_HOURS は実行の間隔 (24 時間) の 2 倍以上にする', () => {
    const lookback = Number(
      workflow.match(/^ {2}LOOKBACK_HOURS: (\d+)$/m)?.[1],
    );
    expect(lookback).toBeGreaterThanOrEqual(48);
  });

  it('次の起動の直前にチェックしても、正常な状態を stale にしない', () => {
    expect(evaluateAt('2026-12-07T17:59:59Z').problem).toBe(false);
  });

  it('次の起動が欠けたら、定刻のチェックで stale にする (2026-12-08 の欠落)', () => {
    expect(codes(evaluateAt('2026-12-07T20:07:00Z'))).toEqual(['stale']);
  });
});

describe('CLI', () => {
  // ワークフローは `node` で起動するため、bun の import ではなく子プロセスで確かめる
  it('node で起動すると、stdin の入力を判定して stdout に JSON を出す', () => {
    const script = fileURLToPath(
      new URL('./evaluate-db-backup-health.mjs', import.meta.url),
    );
    const proc = spawnSync('node', [script], {
      input: JSON.stringify({
        ...base,
        now: '2026-12-17T20:07:00Z',
        executions: [failed('db-backup-bad', '2026-12-17T18:00:02Z')],
      }),
      encoding: 'utf8',
    });
    expect(proc.status).toBe(0);
    const result = JSON.parse(proc.stdout);
    expect(result.problem).toBe(true);
    expect(codes(result)).toEqual(['failed']);
  });
});

describe('executionState', () => {
  it('Completed が True でも succeededCount が 0 なら成功と見なさない', () => {
    expect(
      executionState({
        status: {
          completionTime: '2026-12-17T18:00:53Z',
          conditions: [{ type: 'Completed', status: 'True' }],
        },
      }),
    ).toBe('failed');
  });

  it('Completed が True でも failedCount が 1 以上なら失敗', () => {
    expect(
      executionState({
        status: {
          conditions: [{ type: 'Completed', status: 'True' }],
          succeededCount: 1,
          failedCount: 1,
        },
      }),
    ).toBe('failed');
  });

  it('Completed 条件が無くても failedCount があれば失敗、完了時刻があれば失敗に倒す', () => {
    expect(executionState({ status: { failedCount: 1 } })).toBe('failed');
    expect(
      executionState({ status: { completionTime: '2026-12-17T18:00:53Z' } }),
    ).toBe('failed');
  });

  it('status が無い・形が違う実行は実行中として扱い、時間切れで running_too_long にする', () => {
    expect(executionState({})).toBe('running');
    expect(executionState({ status: { conditions: 'x' } })).toBe('running');
    expect(executionState(null)).toBe('running');
  });
});
