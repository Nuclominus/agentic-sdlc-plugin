#!/usr/bin/env bash
# PreToolUse(Bash) hook — blocks committing/pushing staged secrets and blocks `--no-verify`.
#
# Modeled on android-foundation/hooks/git-guard.sh's shape (same matcher, same fail-open
# philosophy, same exit-2-blocks contract). This one is stack-neutral: it ships in the core
# sdlc plugin because secret hygiene applies to every stack, not just Android.
#
# Scope: the current content of files staged/changed in this commit/push, not repository
# history and not line-level diff hunks — a file this commit/push doesn't touch at all is out
# of scope by design (a key committed before this hook existed, sitting in an untouched file,
# won't be caught); this is a net over touched files' full content, not a line-diff scanner.
#
# Exit 2 → blocks, stderr surfaces to the agent. Exit 0 → proceed. Fails open: any condition
# it cannot evaluate is not a violation.
#
# `--push <commit>`, called by run/cli.mjs push-branch, fails closed instead: only exit 0 with `clean` on
# stdout is a pass; exit 2 lists the matching paths, NUL-terminated. stdin holds the full ids of the commits
# the push target already has, one per line; everything else the commit reaches is scanned.
set -uo pipefail

aws_key='AKIA[0-9A-Z]{16}'
private_key='-----BEGIN ((RSA|EC|OPENSSH|DSA) )?PRIVATE KEY-----'
assigned_secret='(api[_-]?key|secret|token|password)["'"'"']?\s*[:=]\s*["'"'"'][A-Za-z0-9+/_=-]{20,}["'"'"']'

# stdin → the number of matching lines; no match is no failure, so pipefail reports the stage that failed.
count_matches() { tr -d '\0' | { grep -a -c "$@"; [ $? -le 1 ]; }; }

find_hits() {  # $1 = file of object names; adds those that match to $hits, splitting only a list that matches
  local list oid found count
  found=$(git --no-replace-objects cat-file --batch --buffer <"$1" |
    count_matches -Ei -e "$aws_key" -e "$private_key" -e "$assigned_secret") || return 3
  case "$found" in 0) return 0 ;; [1-9]*) ;; *) return 3 ;; esac
  count=$(wc -l <"$1") || return 3
  if [ "$count" -gt 1 ]; then
    split -a 5 -l $(((count + 7) / 8)) "$1" "$1." || return 3
    for list in "$1".*; do find_hits "$list" || return 3; done
    return 0
  fi
  IFS= read -r oid <"$1" || return 3
  found=$(git --no-replace-objects cat-file blob "$oid" | count_matches -E -e "$aws_key" -e "$private_key") || return 3
  [ "$found" != 0 ] ||
    found=$(git --no-replace-objects cat-file blob "$oid" | count_matches -Ei -e "$assigned_secret") || return 3
  case "$found" in 0) ;; [1-9]*) hits="$hits$oid " ;; *) return 3 ;; esac
}

scan_push() {  # $1 = commit, $2 = empty work directory, stdin = known commits
  local tmp=$2 commit known oid path record parents list found hits=" "
  local -a part
  unset GREP_OPTIONS
  export LC_ALL=C
  commit=$(git rev-parse --verify -q "$1^{commit}") || return 3
  printf '%s\n' "$commit" >"$tmp/range" || return 3
  while IFS= read -r known || [ -n "$known" ]; do
    [ -n "$known" ] || continue
    case "$known" in *[!0-9a-f]*) return 3 ;; esac
    [ "${#known}" -eq "${#commit}" ] || return 3
    printf '^%s\n' "$known" || return 3
  done >>"$tmp/range" || return 3
  git --no-replace-objects rev-list --stdin <"$tmp/range" >"$tmp/commits" || return 3
  git --no-replace-objects diff-tree --stdin --root -r -c --no-renames --no-commit-id --raw --no-abbrev -z \
    <"$tmp/commits" >"$tmp/raw" || return 3
  # Raw records: a `:` per parent, a mode and an object per version, a status; then the path.
  while IFS= read -r -d '' record; do
    IFS= read -r -d '' path || return 3
    parents=${record%%[!:]*}
    [ -n "$parents" ] || return 3
    read -r -a part <<<"${record#"$parents"}" || return 3
    [ "${#part[@]}" -eq $((2 * ${#parents} + 3)) ] || return 3
    case "${part[${#parents}]}" in 160000 | 000000) continue ;; esac
    oid=${part[2 * ${#parents} + 1]}
    printf '%s\0%s\0' "$oid" "$path" >&3 || return 3
    printf '%s\n' "$oid" >&4 || return 3
  done <"$tmp/raw" 3>"$tmp/files" 4>"$tmp/all" || return 3
  [ -s "$tmp/all" ] || { printf 'clean'; return 0; }
  sort -u "$tmp/all" >"$tmp/oids" || return 3
  # `cat-file --batch` exits 0 for a missing object.
  found=$(git --no-replace-objects cat-file --batch-check='%(objecttype)' <"$tmp/oids" | sort -u) || return 3
  [ "$found" = blob ] || return 3
  split -a 5 -l 1000 "$tmp/oids" "$tmp/part." || return 3
  for list in "$tmp"/part.*; do find_hits "$list" || return 3; done
  [ "$hits" != " " ] || { printf 'clean'; return 0; }
  while IFS= read -r -d '' oid && IFS= read -r -d '' path; do
    case "$hits" in *" $oid "*) printf '%s\0' "$path" ;; esac
  done <"$tmp/files"
  return 2
}

if [ "${1:-}" = "--push" ]; then
  [ $# -eq 2 ] || exit 3
  scan_dir=$(mktemp -d) || exit 3
  trap 'rm -rf "$scan_dir"' EXIT
  scan_push "$2" "$scan_dir"
  exit $?
fi

payload=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
cmd=$(printf '%s' "$payload" | jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0
[ -n "$cmd" ] || exit 0

# ── 1. --no-verify (and its `git commit` short alias -n) is always denied on commit/push,
# independent of file contents ─────────────────────────────────────────────────────────────
# Strip quoted substrings before flag-scanning, so --no-verify/-n mentioned inside a commit
# message (`-m "..."`) isn't mistaken for the flag. A heredoc body is stripped only when the
# command's first line is nothing but `git ... commit ... -F - <<'DELIM'` with a quoted delimiter
# (no expansion, no line joining in the body). Any `<<` the parser cannot read exactly as the
# shell does, a line ending in a backslash, or a CR/VT/FF anywhere disables stripping for the
# whole command, and a heredoc that never terminates stays in the scan (fails closed).
strip_heredocs() {
  awk -v q="'" '
    function runs_code(t) { return t ~ /\$\(|`/ }
    function is_shell(l) { return l ~ /(^|[^A-Za-z0-9_.\/-])(bash|sh|zsh|dash|ksh|eval|source|exec)([^A-Za-z0-9_]|$)/ }
    function scan(l, row,   n, r, k, rest, after) {
      n = 0; r = l
      while ((k = index(r, "<<")) > 0) {
        rest = substr(r, k + 2)
        if (substr(rest, 1, 1) == "<") { sub(/^<+/, "", rest); r = rest; continue }
        if (!match(rest, word)) return -1
        after = substr(rest, RLENGTH + 1, 1)
        if (after != "" && after != " " && after != "\t") return -1
        n++; op[row, n] = substr(rest, 1, RLENGTH)
        r = substr(rest, RLENGTH + 1)
      }
      return n
    }
    function commit_line(l, o,   s, k) {
      if (l ~ /\\[[:space:]]*$/ || runs_code(l) || is_shell(l)) return 0
      k = index(l, "<<" o); s = substr(l, 1, k - 1) " " substr(l, k + 2 + length(o))
      gsub(q "[^" q "]*" q, "", s); gsub(/"[^"]*"/, "", s)
      if (s ~ /[;&|(){}<>\\"]/ || index(s, q)) return 0
      return s ~ /^[[:space:]]*git([[:space:]]+-[^[:space:]]+)*[[:space:]]+commit([[:space:]]|$)/ \
        && s ~ /[[:space:]](-F|--file)([[:space:]]+|=)-([[:space:]]|$)/
    }
    BEGIN { id = "[A-Za-z_][A-Za-z0-9_]*"; word = "^-?[ \t]*(" q id q "|\"" id "\"|" id ")"; ctrl = "[" sprintf("%c%c%c", 11, 12, 13) "]" }
    { L[NR] = $0; if ($0 ~ /\\$/ || $0 ~ ctrl) unsafe = 1 }
    END {
      for (i = 1; i <= NR; i++) { cnt[i] = scan(L[i], i); if (cnt[i] < 0) unsafe = 1 }
      i = 1
      while (i <= NR) {
        print L[i]; row = i; n = cnt[i]; i++
        if (n <= 0) continue
        elig = !unsafe && row == 1 && n == 1 && op[row, 1] ~ "[\"" q "]" && commit_line(L[row], op[row, 1])
        for (j = 1; j <= n; j++) {
          o = op[row, j]; tb = (o ~ /^-/)
          d = o; sub(/^-?[ \t]*/, "", d); gsub("[\"" q "]", "", d)
          buf = ""; found = 0
          while (i <= NR) {
            t = L[i]; if (tb) sub(/^\t+/, "", t)
            if (t == d) { found = 1; break }
            buf = buf L[i] "\n"; i++
          }
          if (!found) { printf "%s", buf; break }
          if (!elig) printf "%s", buf
          print L[i]; i++
        }
      }
    }'
}
scan_cmd=$(printf '%s\n' "$cmd" | strip_heredocs | sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g")

noverify_hit=0
if printf '%s' "$cmd" | grep -qE '(^|[;&|[:space:]])git([[:space:]]+-[^[:space:]]+)*[[:space:]]+(commit|push)\b' \
   && printf '%s' "$scan_cmd" | grep -qE '(^|[[:space:]])--no-verify\b'; then
  noverify_hit=1
fi

# `-n` is git commit's own documented short alias for --no-verify, and git accepts it bundled
# with other short flags (e.g. `-nm "msg"` == `-n -m "msg"`). git push has NO such alias — its
# `-n` means --dry-run, an unrelated flag — so this only ever applies to `git commit`.
# Scan each chained-command segment (split on ; && || |) separately, not the whole command
# line, so a `-n`/`-name`/etc. belonging to a DIFFERENT command chained alongside a git commit
# (e.g. `git commit -m x && find . -name foo`) is never mistaken for git commit's own flag.
if [ "$noverify_hit" -eq 0 ]; then
  while IFS= read -r segment; do
    [ -n "$segment" ] || continue
    printf '%s' "$segment" | grep -qE '(^|[[:space:]])git([[:space:]]+-[^[:space:]]+)*[[:space:]]+commit\b' || continue
    printf '%s' "$segment" | grep -qE '(^|[[:space:]])-[a-zA-Z]*n[a-zA-Z]*\b' && { noverify_hit=1; break; }
  done <<EOF
$(printf '%s' "$scan_cmd" | sed -E 's/\|\||&&|[;|]/\n/g')
EOF
fi

if [ "$noverify_hit" -eq 1 ]; then
  {
    echo "HOOK BLOCKED — --no-verify is not allowed."
    echo "Pre-commit/pre-push hooks exist to catch problems before they leave your machine;"
    echo "skipping them is a decision for a human to make explicitly outside an agent session."
    echo "Re-run without --no-verify (or -n on git commit). If a hook then fails, fix what it"
    echo "reports; if you cannot, leave the commit or push undone and report the failure as a blocker"
    echo "(the BLOCKERS line of your hand-off, in a pipeline run)."
  } >&2
  exit 2
fi

# Only continue past this point for commit/push/pr-create (the same three publishing
# commands git-guard.sh gates).
printf '%s' "$cmd" | grep -qE '(^|[;&|[:space:]])(git([[:space:]]+-[^[:space:]]+)*[[:space:]]+(commit|push)|gh[[:space:]]+pr[[:space:]]+create)\b' || exit 0

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -n "$root" ] || exit 0
cd "$root" 2>/dev/null || exit 0

files=""
if printf '%s' "$cmd" | grep -qE '[[:space:]]commit\b'; then
  files=$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null)
else
  upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)
  if [ -n "$upstream" ]; then
    files=$(git diff --name-only --diff-filter=ACM "${upstream}...HEAD" 2>/dev/null)
  else
    base=$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)
    [ -n "$base" ] && files=$(git diff --name-only --diff-filter=ACM "${base}...HEAD" 2>/dev/null)
  fi
fi
[ -n "$files" ] || exit 0

# ── 2. Secret patterns — high-confidence only, to keep false positives near zero ──────────
report=$(mktemp) || exit 0
trap 'rm -f "$report"' EXIT
bad=0

check_file() {  # $1 = path
  [ -f "$1" ] || return 0
  local content
  content=$(cat "$1" 2>/dev/null) || return 0

  printf '%s' "$content" | grep -qE "$aws_key" && \
    { printf '  %s  ✗ AWS access key ID pattern\n' "$1" >>"$report"; bad=1; }

  printf '%s' "$content" | grep -qE -- "$private_key" && \
    { printf '  %s  ✗ private key block\n' "$1" >>"$report"; bad=1; }

  printf '%s' "$content" | grep -qEi "$assigned_secret" && \
    { printf '  %s  ✗ assigned key/secret/token/password literal (20+ chars)\n' "$1" >>"$report"; bad=1; }
}

while IFS= read -r f; do
  [ -n "$f" ] || continue
  check_file "$f"
done <<< "$files"

[ "$bad" -eq 0 ] && exit 0

{
  echo "HOOK BLOCKED — likely secret(s) in the change about to be committed/pushed"
  echo
  cat "$report"
  echo
  echo "This scans the current content of files staged/changed in this commit/push, not just"
  echo "the lines being added, and not repository history."
  echo "If this is a false positive (a test fixture, a rotated/dummy key), remove the pattern"
  echo "match or move the value to an untracked file; do not silence this with --no-verify."
} >&2
exit 2
