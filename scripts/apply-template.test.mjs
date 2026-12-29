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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// apply-template.sh は .husky/pre-commit と .husky/commit-msg を他のリポジトリへ配る。
// フックが "$(dirname "$0")/../<パス>" で読むファイルを一緒に配らないと、
// 適用先ではフックが読み込みに失敗し、すべてのコミットが止まる。
// 本物のスクリプトを一時リポジトリへ適用し、フックが読むファイルがそろうことを固定する。
const SCRIPT_PATH = fileURLToPath(
  new URL('./apply-template.sh', import.meta.url),
);

// フックが自分の位置を起点に読むパス ("$(dirname "$0")/../scripts/lib/x.sh" など)
const HOOK_RELATIVE_REF = /\$\(dirname "\$0"\)\/\.\.\/([^"\s]+)/g;

const DISTRIBUTED_HOOKS = ['.husky/pre-commit', '.husky/commit-msg'];

let targetRepo;

beforeEach(() => {
  // macOS の一時ディレクトリはシンボリックリンク経由のため、偽の bun が記録する
  // pwd と比べられるよう実体のパスにそろえる
  targetRepo = realpathSync(
    mkdtempSync(join(tmpdir(), 'apply-template-test-')),
  );
  // apply-template.sh は .git ディレクトリで Git リポジトリと判定し、
  // package.json があるときだけフックを配る。
  mkdirSync(join(targetRepo, '.git'));
  writeFileSync(join(targetRepo, 'package.json'), '{}\n');
});

afterEach(() => {
  rmSync(targetRepo, { recursive: true, force: true });
});

describe('apply-template.sh のフック配布', () => {
  it('フックが読むファイルを一緒に配る', () => {
    const result = spawnSync('bash', [SCRIPT_PATH, targetRepo], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);

    const refs = DISTRIBUTED_HOOKS.flatMap((hook) => {
      const hookPath = join(targetRepo, hook);
      expect(existsSync(hookPath)).toBe(true);
      return [
        ...readFileSync(hookPath, 'utf8').matchAll(HOOK_RELATIVE_REF),
      ].map((match) => match[1]);
    });

    // 抽出の正規表現が壊れて 0 件になり、検査が素通りするのを防ぐ
    expect(refs).toContain('scripts/lib/forbidden-paths.sh');
    expect(refs).toContain('scripts/lib/backend-tests.sh');
    expect(refs).toContain('scripts/lib/check-database-connection.mjs');

    const missing = refs.filter((ref) => !existsSync(join(targetRepo, ref)));
    expect(missing).toEqual([]);
  });
});

// 適用先は toique と構成が違うことがある。toique のためにフックへ足した検査が、
// 適用先のコミットを止めないことを、配ったフックを実際に起動して固定する。
describe('適用先での pre-commit の frontend の型検査', () => {
  let binDir;
  let logPath;

  // 利用者の git 設定や、フックから起動されたときの GIT_DIR 等に左右されないようにする
  function isolatedEnv() {
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
    );
    return {
      ...inherited,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_BUN_LOG: logPath,
    };
  }

  function run(command, args) {
    return spawnSync(command, args, {
      cwd: targetRepo,
      encoding: 'utf8',
      env: isolatedEnv(),
    });
  }

  function stage(path) {
    mkdirSync(dirname(join(targetRepo, path)), { recursive: true });
    writeFileSync(join(targetRepo, path), '{}\n');
    expect(run('git', ['add', '--', path]).status).toBe(0);
  }

  // 配ったフックを起動し、bun を呼んだディレクトリと引数を返す
  function runPreCommit() {
    const result = run('/bin/sh', [join(targetRepo, '.husky/pre-commit')]);
    const calls = existsSync(logPath)
      ? readFileSync(logPath, 'utf8').trim().split('\n')
      : [];
    return { status: result.status, calls };
  }

  beforeEach(() => {
    binDir = join(targetRepo, '.git', 'stub-bin');
    logPath = join(targetRepo, '.git', 'bun.log');
    mkdirSync(binDir);
    // 秘密情報の検査は対象外のため、何もしないコマンドに差し替える
    // (gitleaks が無い環境では、フックがダウンロードを始める)
    const stubs = {
      bun: `printf '%s|%s\\n' "$(pwd)" "$*" >> "$FAKE_BUN_LOG"`,
      'pre-commit': 'exit 0',
      gitleaks: 'exit 0',
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(binDir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(binDir, name), 0o755);
    }
    expect(run('git', ['init', '--quiet']).status).toBe(0);
    expect(run('bash', [SCRIPT_PATH, targetRepo]).status).toBe(0);
  });

  it('frontend/ が無くても、backend/src/ の変更をコミットできる', () => {
    stage('backend/src/index.ts');

    const result = runPreCommit();

    expect(result.status).toBe(0);
    expect(result.calls).toContain(
      `${join(targetRepo, 'backend')}|run typecheck`,
    );
  });

  it('backend から型を生成しない frontend は、backend/src/ の変更では検査しない', () => {
    mkdirSync(join(targetRepo, 'frontend'));
    stage('backend/src/index.ts');

    const result = runPreCommit();

    expect(result.status).toBe(0);
    expect(result.calls).not.toContain(
      `${join(targetRepo, 'frontend')}|run typecheck`,
    );
  });

  for (const path of ['backend/src/index.ts', 'backend/tsconfig.json']) {
    it(`backend から型を生成する構成では、${path} の変更でも frontend を検査する`, () => {
      mkdirSync(join(targetRepo, 'frontend'));
      mkdirSync(join(targetRepo, 'backend'));
      writeFileSync(
        join(targetRepo, 'backend/tsconfig.rpc-types.json'),
        '{}\n',
      );
      stage(path);

      const result = runPreCommit();

      expect(result.status).toBe(0);
      expect(result.calls).toContain(
        `${join(targetRepo, 'frontend')}|run typecheck`,
      );
    });
  }
});
