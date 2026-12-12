# The panel supplies a fixed command and sends data separately on SSH stdin.
set -eu
[ "$(id -u)" = 0 ] || exit 20
[ "$(uname -s)" = Linux ] || exit 21
unset DOCKER_CONTEXT DOCKER_HOST
case "$1" in
    prepare)
        IFS= read -r name
        IFS= read -r key
        if [ "$key" = worker ]; then
            [ -s /etc/jai/openrouter.key ] || exit 22
        fi
        if ! command -v docker >/dev/null 2>&1; then
            [ -f /etc/os-release ] || exit 23
            . /etc/os-release
            case "$ID" in debian|ubuntu) ;; *) exit 23 ;; esac
            export DEBIAN_FRONTEND=noninteractive
            apt-get update </dev/null || exit 24
            set -- docker.io
            if apt-cache show docker-cli >/dev/null 2>&1; then set -- "$@" docker-cli; fi
            apt-get install -y --no-remove --no-install-recommends "$@" </dev/null || exit 24
        fi
        if ! docker info >/dev/null 2>&1; then
            systemctl enable --now docker </dev/null || exit 25
            docker info >/dev/null 2>&1 || exit 25
        fi
        if docker container inspect "$name" >/dev/null 2>&1; then exit 26; fi
        ;;
    build)
        IFS= read -r name
        IFS= read -r agent
        IFS= read -r tools
        docker build -f Dockerfile.worker -t "$name" --build-arg "JAI_AGENT=$agent" --build-arg "JAI_TOOLS=$tools" -
        ;;
    start)
        IFS= read -r name
        IFS= read -r key
        IFS= read -r JAI_PANEL_URL
        IFS= read -r JAI_NODE_ID
        IFS= read -r JAI_PAIRING_CODE
        export JAI_PANEL_URL JAI_NODE_ID JAI_PAIRING_CODE
        set --
        if [ "$key" = worker ]; then
            OPENROUTER_API_KEY=$(cat /etc/jai/openrouter.key)
            [ -n "$OPENROUTER_API_KEY" ] || exit 22
            export OPENROUTER_API_KEY
            set -- -e OPENROUTER_API_KEY
        fi
        docker run -d --name "$name" --init --restart unless-stopped \
            --security-opt no-new-privileges:true --cap-drop ALL \
            -v "$name-data:/app/var" -e JAI_RUNTIME_ROOT=/app/var \
            -e JAI_WORKSPACE_ROOT=/app/var/workspaces -e JAI_MIRROR_PATH=/app/var/mirror \
            -e JAI_NODE_LIVE=1 -e JAI_PANEL_URL -e JAI_NODE_ID -e JAI_PAIRING_CODE "$@" "$name"
        ;;
    *) exit 1 ;;
esac
