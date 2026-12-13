import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  targetRepo = mkdtempSync(join(tmpdir(), 'apply-template-test-'));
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
