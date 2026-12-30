#!/usr/bin/env bash
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOOK="$REPO_ROOT/plugins/android-foundation/hooks/git-guard.sh"
fails=0
NL=$'\n'

expect() {  # $1 = expected exit code, $2 = label, $3 = command
  local code
  jq -n --arg c "$3" '{tool_name: "Bash", tool_input: {command: $c}}' | bash "$HOOK" 2>/dev/null
  code=$?
  [ "$code" = "$1" ] && echo "PASS: $2 (exit $code)" || { echo "FAIL: $2 — expected exit $1, got $code"; fails=$((fails+1)); }
}

box=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$box"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
SRC=app/src/main/kotlin/A.kt
mk_repo() {  # $1 = directory, $2 = Kotlin line committed on branch fix
  git init -q --bare -b main "$1.git"
  git init -q -b main "$1"
  git -C "$1" config user.email t@example.com
  git -C "$1" config user.name t
  git -C "$1" commit -q --allow-empty -m init
  git -C "$1" remote add origin "$1.git"
  git -C "$1" push -q origin main
  git -C "$1" remote set-head origin main
  git -C "$1" checkout -q -b fix
  mkdir -p "$1/$(dirname "$SRC")"
  printf 'package a\n\nimport android.util.Log\n\nfun a() {\n    %s\n}\n' "$2" > "$1/$SRC"
  git -C "$1" add "$SRC"
  git -C "$1" commit -qm change
}
mk_repo "$box/clean" 'val x = 1'
sed -i.bak '/import/d' "$box/clean/$SRC" && rm "$box/clean/$SRC.bak"
git -C "$box/clean" commit -qam clean
mk_repo "$box/bad repo" 'Log.d("a", "b")'
clean="$box/clean"
bad="$box/bad repo"
RUN='node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs"'

cd "$bad" || exit 1
expect 2 "git push with a logging violation" "git push"
expect 2 "push-branch with a logging violation" "$RUN push-branch \"docs/plans/x\" --json"
expect 2 "push-branch by an unquoted path" "node /p/sdlc/tools/run/cli.mjs push-branch docs/plans/x"
expect 2 "a commit in the same command does not replace the push check" "git commit -m x && $RUN push-branch docs/plans/x"
expect 0 "leftovers alone is no push" "$RUN leftovers \"docs/plans/x\" --commit --json"
expect 0 "push-branch from a clean repository, entered with cd" "cd \"$clean\" && $RUN push-branch docs/plans/x"
expect 2 "a mention in a heredoc is checked like a mention of git push" "cat > m <<'EOF'${NL}$RUN push-branch x${NL}EOF"
expect 2 "a mention in an echo is checked like a mention of git push" "echo 'then run/cli.mjs push-branch'"

cd "$clean" || exit 1
expect 0 "push-branch of a clean branch" "$RUN push-branch \"docs/plans/x\" --json"
expect 2 "cd to a quoted path with a space" "cd \"$bad\" && $RUN push-branch docs/plans/x"
expect 2 "cd inside a subshell" "(cd '$bad' && $RUN push-branch docs/plans/x)"
expect 0 "unrelated command" "ls -la"

[ "$fails" -eq 0 ] && { echo "ALL PASS"; exit 0; } || { echo "$fails FAILURE(S)"; exit 1; }
