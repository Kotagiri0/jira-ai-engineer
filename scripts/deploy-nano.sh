#!/bin/sh
set -eu
umask 077

config_root="${XDG_CONFIG_HOME:-$HOME/.config}/jira-ai-engineer"
key_file="$config_root/routerai.key"

if [ "${1:-}" = "--set-key" ]; then
    mkdir -p "$config_root"
    if [ -t 0 ]; then
        printf 'RouterAI key: ' >&2
        terminal_settings=$(stty -g)
        trap 'stty "$terminal_settings"' EXIT
        trap 'exit 1' HUP INT TERM
        stty -echo
    fi
    IFS= read -r routerai_key
    if [ -t 0 ]; then
        stty "$terminal_settings"
        trap - EXIT HUP INT TERM
        printf '\n' >&2
    fi
    if [ -z "$routerai_key" ]; then
        printf 'RouterAI key cannot be empty.\n' >&2
        exit 1
    fi
    new_key=$(mktemp "$config_root/routerai.key.XXXXXX")
    trap 'rm -f -- "$new_key"' EXIT
    printf '%s\n' "$routerai_key" > "$new_key"
    unset routerai_key
    mv -f -- "$new_key" "$key_file"
    printf 'RouterAI key installed.\n'
    exit 0
fi

retry=${1:-}
if [ -n "$retry" ] && [ "$retry" != "--retry" ]; then
    printf 'Usage: %s [--set-key | --retry]\n' "$0" >&2
    exit 2
fi
if [ ! -s "$key_file" ]; then
    printf 'Run %s --set-key before deploying.\n' "$0" >&2
    exit 1
fi
for tool in git node npm flock; do
    command -v "$tool" >/dev/null || { printf 'Missing %s\n' "$tool" >&2; exit 1; }
done
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 13)) { console.error("Deploy requires Node.js 22.13+"); process.exit(1); }'

remote=${JAI_NANO_REMOTE:-https://github.com/Kotagiri0/jira-ai-engineer.git}
deploy_root=${JAI_NANO_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/jira-ai-engineer}
mkdir -p "$deploy_root/releases" "$deploy_root/cache/work" "$deploy_root/cache/npm"
deploy_root=$(cd "$deploy_root" && pwd -P)
mirror="$deploy_root/source.git"
exec 9>"$deploy_root/deploy.lock"
flock -n 9 || exit 0

if [ ! -d "$mirror/objects" ]; then
    git init --bare "$mirror"
fi
git --git-dir="$mirror" fetch --no-tags "$remote" refs/heads/main
revision=$(git --git-dir="$mirror" rev-parse --verify 'FETCH_HEAD^{commit}')
if [ -z "$retry" ] && [ -f "$deploy_root/last-attempt" ] &&
    [ "$(cat "$deploy_root/last-attempt")" = "$revision" ]; then
    exit 0
fi

candidate=$(mktemp -d "$deploy_root/releases/$revision.XXXXXX")
git --git-dir="$mirror" archive --output="$candidate/source.tar" "$revision"
tar -xf "$candidate/source.tar" -C "$candidate"
rm "$candidate/source.tar"
ln -s "$deploy_root/cache/work" "$candidate/.work"
ln -s "$deploy_root/cache/npm" "$candidate/.npm-cache"
printf '%s\n' "$revision" > "$candidate/revision"
cd "$candidate"

printf 'Checking %s. Log: %s/verify.log\n' "$revision" "$candidate"
printf '%s\n' "$revision" > "$deploy_root/last-attempt.tmp"
mv -f -- "$deploy_root/last-attempt.tmp" "$deploy_root/last-attempt"
if ! (npm ci --ignore-scripts --omit=optional --cache .npm-cache && npm test) > verify.log 2>&1; then
    printf 'Unit tests failed for %s. See %s/verify.log\n' "$revision" "$candidate" >&2
    exit 1
fi
if ! LLM_API_KEY="$(cat "$key_file")" LLM_MODE=live LLM_BASE_URL=https://routerai.ru/api/v1 \
    LLM_MODEL=openai/gpt-6.2-sol LLM_RESPONSE_FORMAT=json_schema LLM_PATCH_FORMAT=edits \
    LLM_TIMEOUT_MS=180000 GITHUB_MODE=local JAI_RUNTIME_ROOT="$candidate/var" \
    JAI_WORKSPACE_ROOT="$candidate/var/workspaces" node bin/jai.js verify >> verify.log 2>&1; then
    printf 'Live verification failed for %s. See %s/verify.log\n' "$revision" "$candidate" >&2
    exit 1
fi

node --input-type=module - "$deploy_root" "$candidate" <<'JS'
import fs from "node:fs";
import path from "node:path";

const [root, release] = process.argv.slice(2);
const staged = path.join(root, "current.next");
fs.rmSync(staged, { force: true });
fs.symlinkSync(release, staged, "dir");
fs.renameSync(staged, path.join(root, "current"));
JS
printf 'Deployed %s\n' "$revision"
