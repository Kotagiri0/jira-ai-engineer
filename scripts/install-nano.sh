#!/bin/sh
set -eu

bundle=$(cd "$(dirname "$0")/.." && pwd -P)/.work/nano-ci-cd.bundle
if [ ! -s "$bundle" ]; then
    printf 'Missing deployment bundle at %s\n' "$bundle" >&2
    exit 1
fi

ssh -o BatchMode=yes nano 'umask 077; mkdir -p /opt/jira-ai-engineer; cat > /opt/jira-ai-engineer/nano-ci-cd.bundle' < "$bundle"
ssh -o BatchMode=yes nano /bin/sh -s <<'REMOTE'
set -eu
umask 077
app=/opt/jira-ai-engineer
alpine=/opt/deepseek-harness/alpine
chroot=/usr/sbin/chroot
test -x "$alpine/usr/bin/node"
mkdir -p "$alpine/dev"
test -c "$alpine/dev/null" || mknod -m 666 "$alpine/dev/null" c 1 3
test -c "$alpine/dev/urandom" || mknod -m 666 "$alpine/dev/urandom" c 1 9
if [ ! -s "$alpine/etc/resolv.conf" ]; then
    cat /etc/resolv.conf > "$alpine/etc/resolv.conf"
fi

"$chroot" "$alpine" /bin/sh -s <<'ALPINE'
set -eu
set --
for cmd in git npm flock; do
    command -v "$cmd" >/dev/null || set -- "$@" "$cmd"
done
if [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then
    set -- "$@" ca-certificates
fi
if [ "$#" -gt 0 ]; then
    apk add --no-cache "$@"
fi
id jai >/dev/null 2>&1 || adduser -D -h /home/jai jai
ALPINE

gid=$("$chroot" "$alpine" /bin/sh -c 'id -g jai')
install_dir="$alpine/usr/local/lib/jira-ai-engineer"
mkdir -p "$install_dir"
chmod 755 "$install_dir"
cp "$app/nano-ci-cd.bundle" "$install_dir/nano-ci-cd.bundle"
chgrp "$gid" "$install_dir/nano-ci-cd.bundle"
chmod 640 "$install_dir/nano-ci-cd.bundle"
rm "$app/nano-ci-cd.bundle"

cat > "$app/deploy" <<'RUNNER'
#!/bin/sh
set -eu
alpine=/opt/deepseek-harness/alpine
uid=$(/usr/sbin/chroot "$alpine" /bin/sh -c 'id -u jai')
gid=$(/usr/sbin/chroot "$alpine" /bin/sh -c 'id -g jai')
exec /usr/sbin/chroot --userspec="$uid:$gid" "$alpine" \
    /usr/bin/env -i HOME=/home/jai PATH=/usr/local/bin:/usr/bin:/bin TERM="${TERM:-dumb}" \
    /bin/sh /usr/local/lib/jira-ai-engineer/deploy.sh "$@"
RUNNER
chmod 700 "$app/deploy"

cat > "$install_dir/deploy.sh" <<'DEPLOY'
#!/bin/sh
set -eu
umask 077
cd "$HOME"
remote=https://github.com/Kotagiri0/jira-ai-engineer.git
mirror="$HOME/jai-deploy-source.git"
bundle=/usr/local/lib/jira-ai-engineer/nano-ci-cd.bundle
if [ ! -d "$mirror/objects" ]; then
    git clone --bare "$remote" "$mirror"
fi
if [ -s "$bundle" ]; then
    git --git-dir="$mirror" fetch --no-tags "$bundle" refs/heads/nano-ci-cd:refs/heads/nano-ci-cd
    if git --git-dir="$mirror" merge-base --is-ancestor refs/heads/main refs/heads/nano-ci-cd; then
        git --git-dir="$mirror" update-ref refs/heads/main refs/heads/nano-ci-cd
    elif ! git --git-dir="$mirror" merge-base --is-ancestor refs/heads/nano-ci-cd refs/heads/main; then
        printf 'The deployment commit and public main diverged.\n' >&2
        exit 1
    fi
fi
if [ "${1:-}" = "--set-key" ] && [ -s "$HOME/.config/jira-ai-engineer/routerai.key" ]; then
    printf 'RouterAI key already installed.\n'
    exit 0
fi
if [ "${1:-}" != "--set-key" ] &&
    git --git-dir="$mirror" fetch --no-tags "$remote" refs/heads/main &&
    git --git-dir="$mirror" merge-base --is-ancestor refs/heads/main FETCH_HEAD; then
    git --git-dir="$mirror" update-ref refs/heads/main FETCH_HEAD
fi
deploy_script=$(mktemp "$HOME/deploy-nano.XXXXXX")
trap 'rm -f -- "$deploy_script"' EXIT
git --git-dir="$mirror" show refs/heads/main:scripts/deploy-nano.sh > "$deploy_script"
JAI_NANO_REMOTE="$mirror" sh "$deploy_script" "$@"
DEPLOY
chmod 644 "$install_dir/deploy.sh"
REMOTE

ssh -t nano /opt/jira-ai-engineer/deploy --set-key
ssh -o BatchMode=yes nano /opt/jira-ai-engineer/deploy --retry
ssh -o BatchMode=yes nano /bin/sh -s <<'CRON'
set -eu
umask 077
cron_line='*/15 * * * * /opt/jira-ai-engineer/deploy >> /opt/jira-ai-engineer/deploy.log 2>&1'
cron_file=$(mktemp)
trap 'rm -f -- "$cron_file"' EXIT
crontab -l > "$cron_file" 2>/dev/null || :
if ! grep -Fxq "$cron_line" "$cron_file"; then
    printf '%s\n' "$cron_line" >> "$cron_file"
    crontab "$cron_file"
fi
/etc/init.d/cron enable
/etc/init.d/cron start
printf 'NanoPi deployment verified. Automatic checks run every 15 minutes.\n'
CRON
