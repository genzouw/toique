import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// .husky/pre-push は、push する範囲を git log で読めないときに push を止める。
// 以前は git log の失敗がパイプラインで捨てられ、検査できないまま push が通っていた
// (Issue #1236)。本物の pre-push を一時リポジトリで起動して固定する。
const PRE_PUSH_PATH = fileURLToPath(
  new URL('../../.husky/pre-push', import.meta.url),
);

const Z40 = '0'.repeat(40);
// どのリポジトリにも存在しないコミット
const MISSING_SHA = '1'.repeat(40);

// gitleaks の無い環境を再現するときに、PATH へ置くコマンド
const COMMANDS_WITHOUT_GITLEAKS = ['git', 'sh', 'grep', 'sort', 'dirname'];

let workDir;
let repoDir;
let env;

// 利用者の git 設定や、フックから起動されたときの GIT_DIR 等に左右されないようにする
function isolatedEnv() {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  return {
    ...inherited,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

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
  writeFileSync(join(repoDir, path), 'placeholder\n');
  git(['add', '-f', '--', path]);
  git(['commit', '--quiet', '--no-verify', '-m', `add ${path}`]);
  return git(['rev-parse', 'HEAD']);
}

// 本物の git は sh を起動する。PATH を差し替えても影響を受けないよう絶対パスで呼ぶ
function prePush(refs, extraEnv = {}) {
  const input = refs
    .map(
      ([localSha, remoteSha]) =>
        `refs/heads/main ${localSha} refs/heads/main ${remoteSha}\n`,
    )
    .join('');
  return spawnSync('/bin/sh', [PRE_PUSH_PATH, 'origin', 'unused-url'], {
    cwd: repoDir,
    encoding: 'utf8',
    env: { ...env, ...extraEnv },
    input,
  });
}

// 実物の gitleaks と同じく、範囲が不正でも終了コード 0 を返す
function withGitleaks() {
  const binDir = join(workDir, 'with-gitleaks');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'gitleaks'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(binDir, 'gitleaks'), 0o755);
  return { PATH: `${binDir}:${process.env.PATH}` };
}

function withoutGitleaks() {
  const binDir = join(workDir, 'without-gitleaks');
  mkdirSync(binDir);
  for (const command of COMMANDS_WITHOUT_GITLEAKS) {
    symlinkSync(Bun.which(command), join(binDir, command));
  }
  return { PATH: binDir, XDG_CACHE_HOME: join(workDir, 'empty-cache') };
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pre-push-test-'));
  repoDir = join(workDir, 'repo');
  mkdirSync(repoDir);
  env = isolatedEnv();
  git(['init', '--quiet']);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('.husky/pre-push の git log の失敗', () => {
  for (const [label, gitleaksEnv] of [
    ['gitleaks があるとき', withGitleaks],
    ['gitleaks が無いとき', withoutGitleaks],
  ]) {
    it(`${label}、remote_sha がローカルに無ければ push を止める`, () => {
      const sha = commit('README.md');
      const result = prePush([[sha, MISSING_SHA]], gitleaksEnv());
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        `git log failed for range: ${MISSING_SHA}..${sha}`,
      );
      expect(result.stdout).toContain('git fetch origin refs/heads/main');
    });

    it(`${label}、範囲を読めて禁止ファイルが無ければ push を通す`, () => {
      const base = commit('README.md');
      const sha = commit('index.ts');
      const result = prePush([[sha, base]], gitleaksEnv());
      expect(result.stdout).not.toContain('Security Error');
      expect(result.status).toBe(0);
    });
  }

  it('新規ブランチの push は、範囲を読めて禁止ファイルが無ければ通す', () => {
    const sha = commit('README.md');
    const result = prePush([[sha, Z40]], withGitleaks());
    expect(result.stdout).not.toContain('Security Error');
    expect(result.status).toBe(0);
  });

  it('2 件目の ref の範囲を読めないときも push を止める', () => {
    const base = commit('README.md');
    const sha = commit('index.ts');
    const result = prePush(
      [
        [sha, base],
        [sha, MISSING_SHA],
      ],
      withGitleaks(),
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`git log failed for range: ${MISSING_SHA}`);
  });

  it('ブランチの削除は、remote_sha がローカルに無くても止めない', () => {
    commit('README.md');
    const result = prePush([[Z40, MISSING_SHA]], withGitleaks());
    expect(result.status).toBe(0);
  });

  it('git log の出力を受けた後も、禁止ファイルを含む push を止める', () => {
    const base = commit('README.md');
    const sha = commit('server.pem');
    const result = prePush([[sha, base]], withGitleaks());
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('server.pem');
  });
});

// リポジトリに鍵の文字列を置かないよう、実行のたびに生成する
const { privateKey: PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function realGitleaks() {
  if (!Bun.which('gitleaks')) {
    throw new Error('このテストには PATH 上の gitleaks が必要です');
  }
  return {};
}

// 指定した引数 (sh の case のパターン) を知らない古い git を再現する
function withOldGit(unknownArg) {
  const binDir = join(workDir, 'old-git');
  mkdirSync(binDir);
  writeFileSync(
    join(binDir, 'git'),
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in ${unknownArg}) exit 128 ;; esac
done
exec "${Bun.which('git')}" "$@"
`,
  );
  chmodSync(join(binDir, 'git'), 0o755);
  return { ...realGitleaks(), PATH: `${binDir}:${process.env.PATH}` };
}

function write(path, content) {
  writeFileSync(join(repoDir, path), content);
}

function commitAll(message) {
  git(['add', '-A', '-f']);
  git(['commit', '--quiet', '--no-verify', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

// 現在のブランチから分岐して 1 コミット積み、元のブランチに戻る
function branchWith(name, path, content) {
  const current = git(['branch', '--show-current']);
  git(['checkout', '--quiet', '-b', name]);
  write(path, content);
  commitAll(`${name}: ${path}`);
  git(['checkout', '--quiet', current]);
}

// app.txt がコンフリクトするマージを作り、解消の途中で resolve を実行してコミットする
function mergeWithConflict(resolve) {
  write('app.txt', 'base\n');
  commitAll('base');
  branchWith('side', 'app.txt', 'side\n');
  write('app.txt', 'ours\n');
  const remoteSha = commitAll('ours');
  // コンフリクトで終了コードが 0 にならないため、git() は使わない
  spawnSync('git', ['merge', '--no-edit', 'side'], { cwd: repoDir, env });
  write('app.txt', 'resolved\n');
  resolve();
  return { localSha: commitAll('merge'), remoteSha };
}

// 3 親のマージを作り、コミットの前に resolve を実行する
function octopusMerge(resolve) {
  write('app.txt', 'base\n');
  commitAll('base');
  branchWith('side-a', 'a.txt', 'a\n');
  branchWith('side-b', 'b.txt', 'b\n');
  write('c.txt', 'c\n');
  const remoteSha = commitAll('ours');
  git(['merge', '--quiet', '--no-commit', 'side-a', 'side-b']);
  resolve();
  const localSha = commitAll('merge');
  expect(
    git(['rev-list', '--parents', '-1', localSha]).split(' '),
  ).toHaveLength(4);
  return { localSha, remoteSha };
}

describe('.husky/pre-push のマージコミットの検査', () => {
  for (const [label, merge] of [
    ['コンフリクト解消のマージ', mergeWithConflict],
    ['3 親のマージ', octopusMerge],
  ]) {
    it(`${label}で加えた禁止ファイルは push を止める`, () => {
      const { localSha, remoteSha } = merge(() => write('server.pem', 'x\n'));
      const result = prePush([[localSha, remoteSha]], withGitleaks());
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('server.pem');
    });

    it(`${label}で加えた秘密鍵の内容は gitleaks が push を止める`, () => {
      const { localSha, remoteSha } = merge(() =>
        write('app.txt', PRIVATE_KEY),
      );
      const result = prePush([[localSha, remoteSha]], realGitleaks());
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('gitleaks detected secrets');
    });
  }

  it('remerge の無い git でも、マージで加えた秘密鍵の内容は push を止める', () => {
    const { localSha, remoteSha } = mergeWithConflict(() =>
      write('app.txt', PRIVATE_KEY),
    );
    const result = prePush([[localSha, remoteSha]], withOldGit('--diff-merges=remerge'));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('gitleaks detected secrets');
  });

  it('マージドライバが stderr へ出力しても、範囲内の秘密鍵は push を止める', () => {
    const remoteSha = commit('README.md');
    write('key.txt', PRIVATE_KEY);
    commitAll('add key');
    git(['rm', '--quiet', 'key.txt']);
    commitAll('remove key');
    write('.git/info/attributes', 'app.txt merge=noisy\n');
    git(['config', 'merge.noisy.driver', 'echo noise >&2; exit 1']);
    const { localSha } = mergeWithConflict(() => {});

    const result = prePush([[localSha, remoteSha]], realGitleaks());
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('gitleaks detected secrets');
  });

  it('gitleaks が git の stderr で走査を打ち切ったら push を止める', () => {
    const base = commit('README.md');
    write('.git/info/attributes', 'app.txt diff=noisy\n');
    git(['config', 'diff.noisy.textconv', 'echo noise >&2; cat']);
    write('app.txt', 'app\n');
    const sha = commitAll('app');

    const result = prePush([[sha, base]], realGitleaks());
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('gitleaks could not scan');
  });

  it('git 2.31 より前では、必要な版を案内して push を止める', () => {
    const base = commit('README.md');
    const sha = commit('index.ts');
    const result = prePush(
      [[sha, base]],
      withOldGit('--diff-merges=dense-combined'),
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('requires git 2.31 or later');
  });

  it('リモートにある秘密をマージで取り込んでも push を通す', () => {
    write('app.txt', 'base\n');
    commitAll('base');
    git(['checkout', '--quiet', '-b', 'topic']);
    write('topic.txt', 'topic\n');
    commitAll('topic');
    git(['checkout', '--quiet', '-b', 'upstream', 'HEAD~1']);
    write('server.pem', PRIVATE_KEY);
    const upstreamSha = commitAll('upstream');
    git(['update-ref', 'refs/remotes/origin/main', upstreamSha]);
    git(['checkout', '--quiet', 'topic']);
    git(['merge', '--quiet', '--no-edit', 'upstream']);
    const sha = git(['rev-parse', 'HEAD']);

    const result = prePush([[sha, Z40]], realGitleaks());
    expect(result.stdout).not.toContain('Security Error');
    expect(result.status).toBe(0);
  });
});
