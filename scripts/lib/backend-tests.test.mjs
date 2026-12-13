import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// scripts/lib/backend-tests.sh は、.husky/pre-commit が backend のテストを実行するか
// 飛ばすかを、DB の接続確認の終了コードで決める。飛ばす分岐は警告を出して 0 を返すため、
// 確認の失敗まで「飛ばす」に倒れても気づけない。終了コードごとの扱いを固定する。
//
// 接続確認とテストの実行は、PATH の先頭に置いた偽の bun が受け持つ。偽の bun は
// 呼ばれた引数と DATABASE_URL を記録し、接続確認には FAKE_PROBE_RC の終了コードを返す。
// 接続確認の終了コードそのものは check-database-connection.test.mjs が固定している。
const LIB_PATH = fileURLToPath(new URL('./backend-tests.sh', import.meta.url));
const PRE_COMMIT_PATH = fileURLToPath(
  new URL('../../.husky/pre-commit', import.meta.url),
);
const PROBE_SCRIPT = 'probe.mjs';
const ENV_EXAMPLE_URL = 'postgresql://example@localhost:5433/db';

const FAKE_BUN = `#!/bin/sh
printf '%s|cwd=%s|DATABASE_URL=%s\\n' "$*" "$(pwd)" "\${DATABASE_URL-<unset>}" >> "$FAKE_BUN_LOG"
case "$1" in
  --no-install)
    echo "fake probe stderr" >&2
    exit "$FAKE_PROBE_RC"
    ;;
  run) exit "\${FAKE_TEST_RC:-0}" ;;
  *) exit 99 ;;
esac
`;

let workDir;
let logPath;

beforeEach(() => {
  // macOS の一時ディレクトリはシンボリックリンク経由のため、偽の bun が記録する
  // pwd と比べられるよう実体のパスにそろえる
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'backend-tests-test-')));
  mkdirSync(join(workDir, 'backend'));
  mkdirSync(join(workDir, 'bin'));
  writeFileSync(join(workDir, 'bin', 'bun'), FAKE_BUN);
  chmodSync(join(workDir, 'bin', 'bun'), 0o755);
  writeFileSync(
    join(workDir, '.env.example'),
    `PORT=3000\nDATABASE_URL=${ENV_EXAMPLE_URL}\n`,
  );
  logPath = join(workDir, 'bun.log');
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

// フックと同じく sh -e で source して呼び、戻ったら AFTER を出す
function runBackendTests({ probeRc, testRc = 0, env = {} }) {
  const result = spawnSync(
    'sh',
    [
      '-ec',
      `. "${LIB_PATH}"; run_backend_tests backend ${PROBE_SCRIPT}; echo AFTER`,
    ],
    {
      cwd: workDir,
      encoding: 'utf8',
      env: {
        PATH: `${join(workDir, 'bin')}:${process.env.PATH}`,
        FAKE_BUN_LOG: logPath,
        FAKE_PROBE_RC: String(probeRc),
        FAKE_TEST_RC: String(testRc),
        ...env,
      },
    },
  );
  const calls = existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n')
    : [];
  return { status: result.status, stdout: result.stdout, calls };
}

function probeCall(databaseUrl) {
  return `--no-install ${PROBE_SCRIPT} backend|cwd=${workDir}|DATABASE_URL=${databaseUrl}`;
}

function testCall(databaseUrl) {
  return `run test|cwd=${join(workDir, 'backend')}|DATABASE_URL=${databaseUrl}`;
}

describe('run_backend_tests', () => {
  it('接続確認が 0 ならテストを実行し、.env.example の DATABASE_URL を渡す', () => {
    const result = runBackendTests({ probeRc: 0 });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('AFTER');
    expect(result.calls).toEqual([
      probeCall(ENV_EXAMPLE_URL),
      testCall(ENV_EXAMPLE_URL),
    ]);
  });

  it('DATABASE_URL が設定済みなら .env.example より優先する', () => {
    const url = 'postgresql://exported@127.0.0.1:5432/db';

    const result = runBackendTests({
      probeRc: 0,
      env: { DATABASE_URL: url },
    });

    expect(result.status).toBe(0);
    expect(result.calls).toEqual([probeCall(url), testCall(url)]);
  });

  it('接続確認が 0 でもテストが失敗したら、その終了コードで止める', () => {
    const result = runBackendTests({ probeRc: 0, testRc: 5 });

    expect(result.status).toBe(5);
    expect(result.stdout).not.toContain('AFTER');
  });

  it('接続確認が 3 ならテストを飛ばし、理由を出して 0 を返す', () => {
    const result = runBackendTests({ probeRc: 3 });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Skipping backend tests');
    expect(result.stdout).toContain('fake probe stderr');
    expect(result.stdout).toContain('AFTER');
    expect(result.calls).toEqual([probeCall(ENV_EXAMPLE_URL)]);
  });

  it('接続確認が 4 ならテストを実行し、.env.example の DATABASE_URL は渡さない', () => {
    const result = runBackendTests({ probeRc: 4 });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('AFTER');
    expect(result.calls).toEqual([
      probeCall(ENV_EXAMPLE_URL),
      testCall('<unset>'),
    ]);
  });

  for (const probeRc of [1, 2]) {
    it(`接続確認が ${probeRc} ならテストを飛ばさず、その終了コードで止める`, () => {
      const result = runBackendTests({ probeRc });

      expect(result.status).toBe(probeRc);
      expect(result.stdout).toContain(
        'Failed to check the database connection',
      );
      expect(result.stdout).toContain('fake probe stderr');
      expect(result.stdout).not.toContain('AFTER');
      expect(result.calls).toEqual([probeCall(ENV_EXAMPLE_URL)]);
    });
  }

  it('.env.example が無く DATABASE_URL も未設定なら、空の DATABASE_URL で接続確認に任せる', () => {
    rmSync(join(workDir, '.env.example'));

    const result = runBackendTests({ probeRc: 4 });

    expect(result.status).toBe(0);
    expect(result.calls).toEqual([probeCall(''), testCall('<unset>')]);
  });
});

describe('.husky/pre-commit', () => {
  it('backend を起点に、フックの位置から接続確認のスクリプトを渡して呼ぶ', () => {
    expect(readFileSync(PRE_COMMIT_PATH, 'utf8')).toContain(
      'run_backend_tests backend "$(dirname "$0")/../scripts/lib/check-database-connection.mjs"',
    );
  });
});
