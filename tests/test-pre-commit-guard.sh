#!/usr/bin/env bash
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOOK="$REPO_ROOT/plugins/sdlc/hooks/pre-commit-guard.sh"
fails=0

run_hook() {  # JSON-escapes $1 so a command containing a quoted commit message stays valid JSON.
  local escaped
  escaped=$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | awk 'NR > 1 { printf "\\n" } { gsub("\r", "\\r"); printf "%s", $0 }')
  printf '{"tool_name":"Bash","tool_input":{"command":"%s"}}' "$escaped" | bash "$HOOK"
  echo "EXIT:$?"
}

check_blocked() {  # $1 label, $2 command
  out=$(run_hook "$2")
  code=$(printf '%s' "$out" | grep -o 'EXIT:[0-9]*' | cut -d: -f2)
  [ "$code" = "2" ] && echo "PASS: $1 (blocked)" || { echo "FAIL: $1 — expected exit 2, got $code"; fails=$((fails+1)); }
}
check_allowed() {  # $1 label, $2 command
  out=$(run_hook "$2")
  code=$(printf '%s' "$out" | grep -o 'EXIT:[0-9]*' | cut -d: -f2)
  [ "$code" = "0" ] && echo "PASS: $1 (allowed)" || { echo "FAIL: $1 — expected exit 0, got $code"; fails=$((fails+1)); }
}

check_blocked "no-verify on commit" 'git commit --no-verify -m x'
check_blocked "no-verify on push"   'git push --no-verify'
check_allowed "unrelated bash command" 'ls -la'
check_allowed "commit with no staged files" 'git commit -m x'
check_allowed "no-verify text inside a quoted commit message" 'git commit -m "please dont use --no-verify here"'
check_blocked "-n as its own flag on commit"     'git commit -n -m x'
check_blocked "-n bundled with -m on commit"     'git commit -nm x'
check_allowed "-n substring inside a quoted commit message" 'git commit -m "see section -n for details"'
check_allowed "-n on push is --dry-run, not --no-verify" 'git push -n'

NL=$'\n'
check_allowed "no-verify inside a quoted-delimiter heredoc message" "git commit -F - <<'EOF'${NL}fix: x${NL}${NL}never pass --no-verify or -n${NL}EOF"
check_blocked "unquoted-delimiter heredoc is scanned (the shell expands it)" "git commit -F - <<EOF${NL}never pass --no-verify${NL}EOF"
check_blocked "no-verify on the heredoc's own command line" "git commit --no-verify -F - <<'EOF'${NL}msg${NL}EOF"
check_blocked "no-verify after the heredoc ends" "cat > m <<'EOF'${NL}text${NL}EOF${NL}git commit --no-verify -F m"
check_blocked "heredoc fed to a shell still runs its body" "bash <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "heredoc piped into a shell still runs its body" "cat <<'EOF' | sh${NL}git commit -n -m x${NL}EOF"
check_blocked "heredoc inside a command substitution" "git commit -F - <<'M'\$(bash <<'EOF'${NL}git commit --no-verify -m x${NL}EOF${NL})${NL}M"
check_blocked "unquoted heredoc body runs a substitution" "git commit -F - <<EOF${NL}\$(git commit --no-verify -m x)${NL}EOF"
check_blocked "heredoc opener inside quotes is not a heredoc" "git commit -F - -m '<<X'${NL}git commit --no-verify -m y${NL}X"
check_blocked "a shell heredoc ending first exposes the next lines" "bash <<'X'${NL}git commit -F - <<'Y'${NL}X${NL}git commit --no-verify -m z${NL}Y"
check_blocked "an unterminated message heredoc is scanned" "git commit -F - <<'EOF'${NL}--no-verify"
check_blocked "heredoc to cat is not a commit message" "cat > m <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "heredoc bound to a shell after a separator" "git commit -F - ; bash <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "heredoc bound to a group with a shell" "{ git commit -F - -x; sh; } <<'EOF'${NL}git commit --no-verify -m x${NL}EOF"
check_blocked "delimiter word longer than the identifier" "git commit -F - <<EOF'X'${NL}msg${NL}EOFX${NL}git commit --no-verify -m y${NL}EOF"
check_blocked "backslash-quoted shell heredoc ending first" "bash <<\\X${NL}git commit -F - <<'Y'${NL}X${NL}git commit --no-verify -m z${NL}Y"
check_blocked "line continuation after the opener" "git commit -F - <<'E' \\${NL}--no-verify${NL}E"
CR=$'\r'
check_blocked "line continuation before the opener line" "true \\${NL}git commit -F - <<'E'${NL}--no-verify${NL}E"
check_blocked "opener line inside a multi-line quoted string" "echo '${NL}git commit -F - <<'E'${NL}--no-verify${NL}E"
check_blocked "carriage return after the delimiter" "git commit -F - <<'E'${CR}${NL}--no-verify${NL}E"
check_blocked "backslash-newline inside the body" "git commit -F - <<'E'${NL}x \\${NL}E${NL}git commit --no-verify -m y${NL}E"
check_allowed "commit message heredoc with -q before -F" "git commit -q -F - <<'EOF'${NL}fix: x${NL}${NL}do not use --no-verify${NL}EOF"

# ── run/cli.mjs push-branch is a push of the repository it runs in ────────────────────────
box=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$box"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
mk_repo() {  # $1 = directory, $2 = content committed on branch fix
  git init -q --bare -b main "$1.git"
  git init -q -b main "$1"
  git -C "$1" config user.email t@example.com
  git -C "$1" config user.name t
  git -C "$1" commit -q --allow-empty -m init
  git -C "$1" remote add origin "$1.git"
  git -C "$1" push -q origin main
  git -C "$1" remote set-head origin main
  git -C "$1" checkout -q -b fix
  printf '%s\n' "$2" > "$1/a.txt"
  git -C "$1" add a.txt
  git -C "$1" commit -qm change
}
mk_repo "$box/clean" 'nothing here'
mk_repo "$box/leaky repo" 'AKIAABCDEFGHIJKLMNOP'
clean="$box/clean"
leaky="$box/leaky repo"
RUN='node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs"'

cd "$leaky" || exit 1
check_blocked "push-branch with a key on the branch" "$RUN push-branch \"docs/plans/x\" --json"
check_blocked "push-branch by an unquoted path" "node /p/sdlc/tools/run/cli.mjs push-branch docs/plans/x"
check_blocked "push-branch by a single-quoted path" "node '/p/sdlc/tools/run/cli.mjs' push-branch docs/plans/x"
check_blocked "push-branch on a continued line" "$RUN \\${NL}  push-branch docs/plans/x"
check_blocked "a commit in the same command does not replace the push check" "git commit -m x && $RUN push-branch docs/plans/x"
check_allowed "leftovers alone is no push" "$RUN leftovers \"docs/plans/x\" --commit --json"
check_allowed "another run command that names push-branch elsewhere" "$RUN scope docs/plans/push-branch --push --json"
check_allowed "push-branch from a clean repository, entered with cd" "cd \"$clean\" && $RUN push-branch docs/plans/x"
check_blocked "a mention in a heredoc is scanned like a mention of git push" "cat > m <<'EOF'${NL}$RUN push-branch x${NL}EOF"
check_blocked "a mention in an echo is scanned like a mention of git push" "echo 'then run/cli.mjs push-branch'"

cd "$clean" || exit 1
check_allowed "push-branch of a clean branch" "$RUN push-branch \"docs/plans/x\" --json"
check_allowed "a mention where the branch is clean" "echo 'then run/cli.mjs push-branch'"
check_blocked "cd to a quoted path with a space" "cd \"$leaky\" && $RUN push-branch docs/plans/x"
check_blocked "cd inside a subshell" "(cd '$leaky' && $RUN push-branch docs/plans/x)"
check_blocked "two cds in a row, the second relative" "cd \"$box\" && cd 'leaky repo' && $RUN push-branch docs/plans/x"
check_blocked "cd on its own line" "cd \"$leaky\"${NL}$RUN push-branch docs/plans/x"
printf 'AKIAABCDEFGHIJKLMNOP\n' > staged.txt
git add staged.txt
check_blocked "the staged files of a commit are still checked beside a push-branch" "git commit -m x && $RUN push-branch docs/plans/x"
check_allowed "staged files are not part of a push-branch" "$RUN push-branch docs/plans/x"

[ "$fails" -eq 0 ] && { echo "ALL PASS"; exit 0; } || { echo "$fails FAILURE(S)"; exit 1; }
