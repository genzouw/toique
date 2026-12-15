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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// scripts/lib/forbidden-paths.sh は、.husky/pre-commit・.husky/pre-push・
// .github/workflows/forbidden-paths.yml・scripts/run-security-scans-local.sh が
// 共有する禁止パスの判定である。以前は同じ正規表現を 4 か所に書き写しており、
// pre-push だけが古いまま `.secretlintrc.json` を止め `config.env` を通していた
// (Issue #1224)。判定そのもの、本物の pre-push での結果、4 か所が複製を持たないことを
// 固定する。
const LIB_PATH = fileURLToPath(
  new URL('./forbidden-paths.sh', import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PRE_PUSH_PATH = join(REPO_ROOT, '.husky/pre-push');
const FAIL_ON_SENSITIVE_FILE_PATH = join(
  REPO_ROOT,
  'scripts/fail-on-sensitive-file.mjs',
);

// 判定を共有する 4 か所
const CONSUMERS = [
  '.husky/pre-commit',
  '.husky/pre-push',
  '.github/workflows/forbidden-paths.yml',
  'scripts/run-security-scans-local.sh',
];

// 止めるべきパス
const BLOCKED_PATHS = [
  '.env',
  'backend/.env',
  '.env.local',
  '.envrc',
  'config.env',
  'backend/config.env',
  'config.env.production',
  'id_rsa',
  'id_ed25519',
  'certs/server.pem',
  'config/credentials.json',
  'app-secret.json',
  'terraform.tfstate',
  'infra/terraform.tfstate.backup',
  'infra/cdktf.out/stacks/main.json',
  'infra/.terraform/providers/x',
  '.claude/settings.local.json',
  '.Jules/notes.md',
  'pr_body.md',
  'fix.patch',
  'debug.log',
];

// 通すべきパス。前半は禁止パスに一致したうえで許可リストで通るもの
const ALLOWED_PATHS = [
  '.env.example',
  'frontend/.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.secretlintrc.json',
  'nested/dir/.secretlintrc.json',
];
const UNRELATED_PATHS = ['README.md', 'backend/src/db.ts', 'src/index.ts'];

function filterForbiddenPaths(paths, { setup = '' } = {}) {
  return spawnSync(
    'sh',
    ['-c', `. "$1" && ${setup} filter_forbidden_paths`, 'sh', LIB_PATH],
    {
      encoding: 'utf8',
      input: paths.length > 0 ? `${paths.join('\n')}\n` : '',
    },
  );
}

describe('filter_forbidden_paths', () => {
  for (const path of BLOCKED_PATHS) {
    it(`${path} を禁止パスとして出力する`, () => {
      const result = filterForbiddenPaths([path]);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${path}\n`);
    });
  }

  for (const path of [...ALLOWED_PATHS, ...UNRELATED_PATHS]) {
    it(`${path} は出力しない`, () => {
      const result = filterForbiddenPaths([path]);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    });
  }

  it('混在した入力から禁止パスだけを入力順に出力する', () => {
    const result = filterForbiddenPaths([
      'README.md',
      'config.env',
      '.secretlintrc.json',
      '.env',
      '.env.example',
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('config.env\n.env\n');
  });

  it('空の入力では何も出力せず終了コード 0 を返す', () => {
    const result = filterForbiddenPaths([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('禁止パスの grep が異常終了したら、その終了コードを返す', () => {
    const result = filterForbiddenPaths(['config.env'], {
      setup: "FORBIDDEN_PATH_PATTERN='(';",
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('許可リストの grep が異常終了したら、その終了コードを返す', () => {
    const result = filterForbiddenPaths(['config.env'], {
      setup: "ALLOWED_PATH_PATTERN='(';",
    });
    expect(result.status).toBe(2);
  });
});

describe('fail-on-sensitive-file.mjs の許可リストとの一致', () => {
  // lint-staged 経由の fail-on-sensitive-file.mjs は、グロブで選ばれた候補に
  // SAFE_FILE_PATTERNS だけを当てる。許可リストが片方だけ変わると、
  // コミット時 (lint-staged) と push・CI (forbidden-paths.sh) で結果が食い違う。
  for (const path of [...BLOCKED_PATHS, ...ALLOWED_PATHS]) {
    it(`${path} の判定が一致する`, () => {
      const blockedByLib = filterForbiddenPaths([path]).stdout !== '';
      const mjs = spawnSync('node', [FAIL_ON_SENSITIVE_FILE_PATH, path], {
        encoding: 'utf8',
      });
      expect(mjs.status === 1).toBe(blockedByLib);
    });
  }
});

describe('判定を共有する 4 か所', () => {
  for (const consumer of CONSUMERS) {
    it(`${consumer} は forbidden-paths.sh を読み、正規表現の複製を持たない`, () => {
      const content = readFileSync(join(REPO_ROOT, consumer), 'utf8');
      expect(content).toContain('forbidden-paths.sh');
      expect(content).toContain('filter_forbidden_paths');
      // 禁止パスの正規表現に固有の断片。書き写しが戻ってきたら落ちる
      expect(content).not.toContain(String.raw`cdktf\.out`);
      expect(content).not.toContain(String.raw`secretlintrc\.json`);
    });
  }
});

describe('.husky/pre-push', () => {
  const Z40 = '0'.repeat(40);
  let workDir;
  let repoDir;
  let env;

  // 利用者の git 設定（署名・フック・既定ブランチ）に左右されないよう、
  // グローバル・システムの設定を読ませない
  function git(args) {
    const result = spawnSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      env,
    });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
  }

  function commit(path) {
    const fullPath = join(repoDir, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, 'placeholder\n');
    git(['add', '--', path]);
    git(['commit', '--quiet', '--no-verify', '-m', `add ${path}`]);
    return git(['rev-parse', 'HEAD']);
  }

  // 新規ブランチの push として本物の pre-push を起動する
  function prePush(localSha) {
    return spawnSync('sh', [PRE_PUSH_PATH, 'origin', 'unused-url'], {
      cwd: repoDir,
      encoding: 'utf8',
      env,
      input: `refs/heads/main ${localSha} refs/heads/main ${Z40}\n`,
    });
  }

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'forbidden-paths-pre-push-'));
    repoDir = join(workDir, 'repo');
    mkdirSync(repoDir);
    // gitleaks の有無で結果が変わらないよう、何も検知しない gitleaks を PATH の先頭に置く
    const binDir = join(workDir, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'gitleaks'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(binDir, 'gitleaks'), 0o755);
    env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    git(['init', '--quiet']);
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('config.env を含む push を止める', () => {
    const sha = commit('config.env');
    const result = prePush(sha);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('config.env');
  });

  it('.secretlintrc.json を含む push は止めない', () => {
    const sha = commit('.secretlintrc.json');
    const result = prePush(sha);
    expect(result.stdout).not.toContain('Security Error');
    expect(result.status).toBe(0);
  });

  it('途中のコミットで追加後に削除された禁止ファイルも止める', () => {
    commit('backend/config.env');
    git(['rm', '--quiet', '--', 'backend/config.env']);
    git(['commit', '--quiet', '--no-verify', '-m', 'remove']);
    const sha = commit('README.md');
    const result = prePush(sha);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('backend/config.env');
  });
});
