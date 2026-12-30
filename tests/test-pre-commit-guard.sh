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

# ── --push: the direct mode run/cli.mjs push-branch calls, over the commits it pushes ─────
box=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$box"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
KEY='AKIAABCDEFGHIJKLMNOP'
mk_repo() {  # $1 = directory: branch fix over a pushed main that already holds old.txt with a key
  git init -q --bare -b main "$1.git"
  git init -q -b main "$1"
  git -C "$1" config user.email t@example.com
  git -C "$1" config user.name t
  printf 'x %s\n' "$KEY" > "$1/old.txt"
  git -C "$1" add old.txt
  git -C "$1" commit -qm init
  git -C "$1" remote add origin "$1.git"
  git -C "$1" push -q origin main
  git -C "$1" remote set-head origin main
  git -C "$1" checkout -q -b fix
}
save() {  # $1 = directory, $2 = path, $3 = content
  mkdir -p "$(dirname "$1/$2")"
  printf '%s\n' "$3" > "$1/$2"
  git -C "$1" add -A
  git -C "$1" commit -qm change
}
check_push() {  # $1 label, $2 directory, $3 expected exit code, $4 expected output (newlines for NUL), rest = arguments
  local label=$1 dir=$2 want=$3 text=$4 got code
  shift 4
  (cd "$dir" && bash "$HOOK" --push "$@" </dev/null >"$box/out" 2>"$box/err")
  code=$?
  got=$(tr '\0' '\n' < "$box/out")
  if [ "$code" = "$want" ] && [ "$got" = "$text" ] && ! grep -q "$KEY" "$box/out" "$box/err"; then echo "PASS: $label (exit $code)"
  else echo "FAIL: $label — expected exit $want and '$text', got $code and '$got'"; fails=$((fails+1)); fi
}
a="$box/a"; mk_repo "$a"
save "$a" a.txt 'nothing here'
check_push "a clean commit; the key the remote already has is not scanned" "$a" 0 clean HEAD origin
check_push "without a remote every tracked file is scanned" "$a" 2 old.txt HEAD
check_push "a remote without tracking refs counts as none" "$a" 2 old.txt HEAD elsewhere
git -C "$a" mv old.txt moved.txt && git -C "$a" commit -qm rename
check_push "a renamed file counts as added" "$a" 2 moved.txt HEAD origin
b="$box/b"; mk_repo "$b"
save "$b" 'dir with space/clé ñ.txt' "$KEY"
check_push "a path with a space and non-ASCII letters" "$b" 2 'dir with space/clé ñ.txt' HEAD origin
git -C "$b" rm -q 'dir with space/clé ñ.txt' && git -C "$b" commit -qm undo
check_push "a key a later pushed commit removed" "$b" 2 'dir with space/clé ñ.txt' HEAD origin
c="$box/c"; mk_repo "$c"
save "$c" key.pem '-----BEGIN RSA PRIVATE KEY-----'
save "$c" conf.txt 'api_key = "abcdefghij0123456789"'
save "$c" big.txt "$KEY
$(head -c 300000 /dev/zero | tr '\0' 'a')"
check_push "every pattern, and a match early in a large file" "$c" 2 'big.txt
conf.txt
key.pem' HEAD origin
d="$box/d"; mk_repo "$d"
save "$d" a.txt 'nothing here'
git -C "$d" checkout -q main && save "$d" b.txt "$KEY" && git -C "$d" push -q origin main
git -C "$d" checkout -q fix && git -C "$d" merge -q --no-edit main
check_push "a merge of commits the remote has brings nothing new" "$d" 0 clean HEAD origin
printf '%s\n' "$KEY" > "$d/evil.txt"; git -C "$d" add evil.txt; git -C "$d" commit -q --amend --no-edit
check_push "a file only the merge commit adds" "$d" 2 evil.txt HEAD origin
check_push "an unknown commit is an error, never clean" "$d" 3 '' nonsense origin
check_push "a missing commit is an error, never clean" "$d" 3 ''
check_push "outside a repository is an error, never clean" "$box" 3 '' HEAD origin

# ── hook input is judged as before: the command text of push-branch is not parsed ─────────
cd "$b" || exit 1
save "$b" again.txt "$KEY"
check_blocked "a plain git push is still scanned" 'git push'
check_allowed "push-branch does its own check" 'node "${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" push-branch docs/plans/x'

[ "$fails" -eq 0 ] && { echo "ALL PASS"; exit 0; } || { echo "$fails FAILURE(S)"; exit 1; }
