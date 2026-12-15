#!/bin/sh
# このファイルは実行せず、`.` (source) して使うライブラリスクリプトである。
# POSIX sh (.husky/pre-commit・.husky/pre-push) と bash
# (.github/workflows/forbidden-paths.yml・scripts/run-security-scans-local.sh) の
# 両方から source されるため、POSIX 互換の構文のみを使用すること。
#
# 「存在自体がリスクとなるファイル（シークレットそのもの、インフラの状態ファイル、
# AI の作業跡など）」のパスを判定する唯一の定義。以前は同じ正規表現を上記 4 か所に
# 書き写しており、.husky/pre-push だけが更新から取り残されて、`.secretlintrc.json` を
# 止める一方で `config.env` を通していた (Issue #1224)。
#
# lint-staged (package.json のグロブ) と scripts/fail-on-sensitive-file.mjs は、
# グロブで候補を選ぶ別の仕組みである。許可リストを変えるときは
# fail-on-sensitive-file.mjs の SAFE_FILE_PATTERNS も合わせて直す。

# 禁止パス。
# `(^|/)\.env.*` はパス区切り直後がドット始まりのファイル（`.env` `.env.local`
# `.envrc` 等）しか拾わず、`config.env` のようなドット始まりでない env ファイルを
# 見逃すため、`.tfstate(\..*)?` と同じ形の非アンカー代替 `.*\.env(\..*)?` を足している。
FORBIDDEN_PATH_PATTERN='((^|/)\.env.*|.*\.env(\..*)?|\.cursor/.*|\.claude/.*|\.aider.*|\.windsurf/.*|\.jules/.*|\.Jules/.*|.*credentials.*\.json|.*secret.*\.json|.*\.pem|.*\.key|.*\.p12|.*\.p8|.*\.keystore|.*\.jks|.*_rsa|.*_ed25519|.*_ecdsa|.*\.sqlite|.*\.db|.*\.log|\.npmrc|\.netrc|.*\.tfstate(\..*)?|(^|/)cdktf\.out(/.*)?|(^|/)\.terraform(/.*)?|(^|/)(pr[_-]body|pr[_-]description|issue[_-]body|commit[_-]msg)[^/]*\.(txt|md)|.*\.(http|rest|patch|diff|local))$'

# 禁止パスに一致しても許可するパス。
# `.env.example` 等のテンプレート（機密値を含まない雛形）と、`.secretlintrc.json`
# （ファイル名に "secret" を含むだけの正当な設定ファイル）。
ALLOWED_PATH_PATTERN='(^|/)(\.env\.(example|sample|template|dist)|\.secretlintrc\.json)$'

# Usage: <パスを 1 行 1 件で出力するコマンド> | filter_forbidden_paths
# 標準入力のパス（リポジトリのルートからの相対パス）のうち、禁止パスに当たるものを
# 標準出力へ出す。該当が無ければ何も出力せず終了コード 0 を返す。
# grep の終了コード 1（該当なし）だけを正常として扱い、2 以上（正規表現の誤りや
# 読み込みの失敗）はそのまま返す。呼び出し元の `set -e` で止まり、検査できなかった
# ことが「禁止ファイルなし」に紛れない。
# grep に `LC_ALL=C` を付けるのは、UTF-8 ロケールの GNU grep が不正な UTF-8 のパスを
# バイナリ扱いし、一致した行を出力しないのを防ぐため。
filter_forbidden_paths() {
  _forbidden_paths_rc=0
  _forbidden_paths_candidates=$(LC_ALL=C grep -E "$FORBIDDEN_PATH_PATTERN") || _forbidden_paths_rc=$?
  if [ "$_forbidden_paths_rc" -eq 1 ]; then
    return 0
  fi
  if [ "$_forbidden_paths_rc" -ne 0 ]; then
    return "$_forbidden_paths_rc"
  fi

  _forbidden_paths_rc=0
  printf '%s\n' "$_forbidden_paths_candidates" | LC_ALL=C grep -Ev "$ALLOWED_PATH_PATTERN" || _forbidden_paths_rc=$?
  if [ "$_forbidden_paths_rc" -gt 1 ]; then
    return "$_forbidden_paths_rc"
  fi
  return 0
}
