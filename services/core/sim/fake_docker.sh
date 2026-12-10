#!/bin/sh
# A stand-in for the `docker` CLI so the container-lifecycle routes can be exercised without a daemon.
# It answers exactly the four commands the client issues and keeps each container's state in a file, so a test can
# prove what the core actually asked for (a second `create` shows up as a second id) instead of trusting the row.
# Every invocation is appended to $FAKE_DOCKER_LOG when that is set.
[ -n "$FAKE_DOCKER_LOG" ] && echo "$*" >> "$FAKE_DOCKER_LOG"
STATE_DIR="${FAKE_DOCKER_STATE:-/tmp/fake-docker-state}"
mkdir -p "$STATE_DIR"
cmd="$1"
case "$cmd" in
  --version) echo "Docker version 27.0.0-fake, build fake"; exit 0 ;;
  create)
    # args: create --name N --label L -v V -w W IMAGE sleep infinity
    n=$(date +%s%N | tail -c 7)
    id="fake$(printf '%06d' $(( $$ % 1000000 )))$n"
    echo "created" > "$STATE_DIR/$id"
    echo "$id"; exit 0 ;;
  start)
    [ -f "$STATE_DIR/$2" ] || { echo "No such container: $2" >&2; exit 1; }
    echo "running" > "$STATE_DIR/$2"; exit 0 ;;
  stop)
    # args: stop --time 5 ID  (the id is the last argument, whatever the flags before it)
    eval "id=\${$#}"
    [ -f "$STATE_DIR/$id" ] || { echo "No such container: $id" >&2; exit 1; }
    echo "exited" > "$STATE_DIR/$id"; exit 0 ;;
  inspect)
    # args: inspect --format {{.State.Status}} ID
    id="$4"; [ -n "$id" ] || id="$3"
    [ -f "$STATE_DIR/$id" ] || { echo "No such object: $id" >&2; exit 1; }
    cat "$STATE_DIR/$id"; exit 0 ;;
  *) echo "fake docker: unsupported command $cmd" >&2; exit 1 ;;
esac
