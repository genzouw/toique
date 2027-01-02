import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// backup/backup.sh は pg_dump の前に、送信を取り消されたメッセージの本文とフォームの回答を消し直す。
// 呼び出しを外す・順序を入れ替える・失敗を握りつぶすといった退行は、
// 日次ジョブが成功して見えるため気づきにくい。
// PATH の先頭に偽の psql / pg_dump / gcloud を置き、呼び出しの順序と終了コードを固定する。
const SCRIPT_PATH = fileURLToPath(
  new URL('../backup/backup.sh', import.meta.url),
);
const SQL_PATH = fileURLToPath(
  new URL('../backup/erase-unsent-messages.sql', import.meta.url),
);

let workDir;
let binDir;
let callLog;

function writeStub(name, body) {
  const path = join(binDir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'backup-'));
  binDir = join(workDir, 'bin');
  mkdirSync(binDir);
  callLog = join(workDir, 'calls.log');

  writeStub(
    'psql',
    `echo "psql $*" >> "$FAKE_CALL_LOG"
[ -z "$FAKE_PSQL_FAIL" ] || exit 3`,
  );
  // backup.sh はダンプが小さすぎると失敗するため、圧縮しても 1024 バイトを超える乱数を出す
  writeStub(
    'pg_dump',
    `echo pg_dump >> "$FAKE_CALL_LOG"
head -c 4096 /dev/urandom`,
  );
  writeStub('gcloud', `echo "gcloud $2" >> "$FAKE_CALL_LOG"`);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runScript(env = {}) {
  return spawnSync('sh', [SCRIPT_PATH], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${process.env.PATH}`,
      GCS_BUCKET: 'bucket',
      // 接続しないので、ファイル名の生成に使う DB 名があればよい
      DATABASE_URL: 'postgresql://localhost/backup_test',
      FAKE_CALL_LOG: callLog,
      ...env,
    },
  });
}

function calls() {
  return readFileSync(callLog, 'utf8').trim().split('\n');
}

describe('backup/backup.sh', () => {
  it('ダンプより前に、取り消されたメッセージの消し直しを実行する', () => {
    const result = runScript();

    expect(result.status).toBe(0);
    expect(calls()).toEqual([
      `psql postgresql://localhost/backup_test -X -v ON_ERROR_STOP=1 -f ${SQL_PATH}`,
      'pg_dump',
      'gcloud cp',
    ]);
  });

  // SET LOCAL はトランザクションの外では警告が出るだけで効かず、psql は成功のまま終わる
  it('消し直しの SQL は、1 文ずつコミットしても効く SET で時間の上限を決める', () => {
    expect(readFileSync(SQL_PATH, 'utf8')).toMatch(
      /^SET statement_timeout = '60s';$/m,
    );
  });

  it('消し直しに失敗しても、バックアップをアップロードしてから非 0 で終了する', () => {
    const result = runScript({ FAKE_PSQL_FAIL: '1' });

    expect(result.status).toBe(1);
    expect(calls().slice(1)).toEqual(['pg_dump', 'gcloud cp']);
    expect(result.stderr).toContain('erasing unsent messages failed');
    expect(result.stdout).not.toContain('completed successfully');
  });
});
