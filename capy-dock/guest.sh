set -euo pipefail
systemctl start docker
name=capy-sandbox
if [[ $1 == pause ]]; then
    if docker container inspect "$name" >/dev/null 2>&1; then
        if [[ $(docker inspect -f '{{.State.Running}}' "$name") == true ]]; then
            docker exec -u 0 "$name" sh -ec '
                pkill -TERM -u 0 -f "^/usr/local/bin/node /opt/capy/capy-dock-agent.mjs" || :
                rm -f /etc/capy-dock/sandbox-token'
            docker stop -t 5 "$name"
        fi
    fi
    sync
    exit 0
fi
image=$2
shift 2
args=()
for item in "$@"; do
    export "$item"
    args+=(-e "${item%%=*}")
done
if ! docker container inspect "$name" >/dev/null 2>&1; then
    install -d -m 0700 /data/capy
    if [[ ! -e /data/capy/home ]]; then
        docker run --rm --network none -u 0 --entrypoint sh \
            --mount type=bind,src=/data/capy,dst=/target "$image" -ec '
                seed=$(mktemp -d /target/seed.XXXXXX)
                cp -a /home/user "$seed/home"
                install -d -o user -g "$(id -gn user)" /target/workspace
                mv "$seed/home" /target/home
                rmdir "$seed"'
    fi
    docker create --name "$name" --init --pids-limit 4096 --entrypoint sleep \
        --mount type=bind,src=/data/capy/home,dst=/home/user \
        --mount type=bind,src=/data/capy/workspace,dst=/workspace "$image" infinity
fi
docker start "$name" >/dev/null
docker exec -u 0 "$name" sh -ec '
    pkill -TERM -u 0 -f "^/usr/local/bin/node /opt/capy/capy-dock-agent.mjs" || :
    for i in $(seq 1 50); do
        pgrep -u 0 -f "^/usr/local/bin/node /opt/capy/capy-dock-agent.mjs" >/dev/null || break
        sleep 0.1
    done
    ! pgrep -u 0 -f "^/usr/local/bin/node /opt/capy/capy-dock-agent.mjs" >/dev/null || exit 1
    rm -f /etc/capy-dock/sandbox-token
    test -r /opt/capy/capy-dock-agent.mjs'
docker exec -d -u 0 "${args[@]}" "$name" /usr/local/bin/node /opt/capy/capy-dock-agent.mjs
