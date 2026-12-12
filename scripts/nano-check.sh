#!/bin/sh
# Run a disposable copy alongside the active FriendlyWrt release.
# Only this project's configured SSH alias, cache and credentials are used.
set -eu
cd "$(dirname "$0")/.."
mode=${1:-fixture}
case "$mode" in
    fixture|live|holdout|fresh|sie-smoke) ;;
    *) echo "Usage: sh scripts/nano-check.sh [fixture|live|holdout|fresh|sie-smoke]" >&2; exit 2 ;;
esac
sie=${SIE_ENABLED:-0}
case "$sie" in 0|1) ;; *) echo 'SIE_ENABLED must be 0 or 1' >&2; exit 2 ;; esac

# A plain chroot lacks /proc. This outer namespace supplies it temporarily.
# It runs as jai, never mounts the active release, and leaves networking
# available to the orchestrator. Each ESLint check gets its own inner sandbox.
sandbox=$(cat <<'HOST'
set -eu
a=/opt/deepseek-harness/alpine
home=/home/jai
d=$home/.local/share/jira-ai-engineer
uid=$(/usr/sbin/chroot "$a" /usr/bin/id -u jai)
gid=$(/usr/sbin/chroot "$a" /usr/bin/id -g jai)
test "$uid" -gt 0
umask 077
exec /usr/sbin/chroot --userspec="$uid:$gid" / "$a/lib/ld-musl-aarch64.so.1" --library-path "$a/lib:$a/usr/lib" "$a/usr/bin/bwrap" \
 --unshare-all --share-net --die-with-parent --new-session --clearenv --setenv HOME "$home" --setenv PATH /usr/bin:/bin --setenv NODE_ENV test \
 --ro-bind "$a/usr" /usr --ro-bind "$a/bin" /bin --ro-bind "$a/lib" /lib --proc /proc --dev /dev --tmpfs /tmp \
 --ro-bind "$a/etc/resolv.conf" /etc/resolv.conf --ro-bind "$a/etc/ssl" /etc/ssl --ro-bind "$a/etc/passwd" /etc/passwd --ro-bind "$a/etc/group" /etc/group \
 --bind "$a$d/cache" "$d/cache" --bind "$a$d/preflight" "$d/preflight" --ro-bind "$a$home/.config/jira-ai-engineer" "$home/.config/jira-ai-engineer" \
 --chdir "$d/preflight" -- /bin/sh
HOST
)
remote() { ssh -o BatchMode=yes -o ConnectTimeout=10 nano "$sandbox $1"; }
folder=$(remote "-c 'mktemp -d review.XXXXXX'")
case "$folder" in review.[a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9]) ;; *) exit 1 ;; esac
echo "Preflight directory: $folder" >&2
COPYFILE_DISABLE=1 tar -czf - bin config/default.json package.json profiles examples fixtures scenarios tests benchmarks src scripts/holdout.mjs scripts/holdout-regression.cjs |
    remote "-c 'cd $folder && tar xzf -'"
remote "-s -- $folder $mode $sie" <<'RUN'
set -eu
cd "$1"
ln -s "$HOME/.local/share/jira-ai-engineer/cache/work" .work
ln -s "$HOME/.local/share/jira-ai-engineer/cache/npm" .npm-cache
export JAI_RUNNER=bubblewrap GITHUB_MODE=local SIE_ENABLED=$3
if [ "$2" = fixture ]; then
    export LLM_MODE=fixture SIE_ENABLED=0
    node bin/jai.js run --ticket-file examples/comments.json --profile comments --replay comments
    exit
fi
if [ "$3" = 1 ] || [ "$2" = sie-smoke ]; then
    export SIE_ENABLED=1 JAI_REQUIRE_SIE=1
    key="$HOME/.config/jira-ai-engineer/sie.key"
    if [ -s "$key" ]; then
        SIE_API_KEY=$(cat "$key")
        export SIE_API_KEY
    else
        export SIE_BASE_URL=http://127.0.0.1:8080 SIE_RERANK_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2
    fi
    node bin/jai.js sie:smoke >&2
    if [ "$2" = sie-smoke ]; then exit; fi
fi
LLM_API_KEY=$(cat "$HOME/.config/jira-ai-engineer/routerai.key")
test -n "$LLM_API_KEY"
export LLM_API_KEY LLM_MODE=live LLM_BASE_URL=https://routerai.ru/api/v1 LLM_MODEL=openai/gpt-6.2-sol
export LLM_RESPONSE_FORMAT=json_schema LLM_PATCH_FORMAT=edits LLM_TIMEOUT_MS=180000
case "$2" in
  live) node bin/jai.js run --ticket-file examples/comments.json --profile comments ;;
  holdout) node scripts/holdout.mjs --verify --concurrency 2 ;;
  fresh) node scripts/holdout.mjs --verify --fresh --concurrency 1 ;;
esac
RUN
