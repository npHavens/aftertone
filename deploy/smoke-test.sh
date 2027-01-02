#!/usr/bin/env bash
# Run both images together, as Cloud Run does, and check that the gateway reaches the backend.
# Needs no credentials: the app starts with every provider reported as not set up.
#
# Usage: deploy/smoke-test.sh GATEWAY_IMAGE BACKEND_IMAGE
set -euo pipefail

gateway_image=$1
backend_image=$2
backend=aftertone-smoke-backend-$$
gateway=aftertone-smoke-gateway-$$

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker logs "$backend" || true
    docker logs "$gateway" || true
  fi
  docker rm --force "$backend" "$gateway" > /dev/null 2>&1 || true
}
trap cleanup EXIT

# The gateway calls a plain HTTP backend only on loopback, so the two containers share a network
# namespace. Only the gateway's port is published, on a free local port.
docker run --detach --name "$backend" --env PORT=8000 --publish 127.0.0.1::8080 \
  "$backend_image" > /dev/null
docker run --detach --name "$gateway" --network "container:$backend" \
  --env AFTERTONE_BACKEND_ORIGIN=http://127.0.0.1:8000 "$gateway_image" > /dev/null

origin="http://$(docker port "$backend" 8080/tcp)"

for _ in $(seq 60); do
  session=$(curl --silent --fail "$origin/api/session" || true)
  [ -n "$session" ] && break
  sleep 1
done

# A session is stored in SQLite, so this also proves the backend can write its database.
grep --quiet '"csrfToken"' <<< "$session"
echo "ok: the gateway reached the backend, which created a session"

curl --silent --fail "$origin/" | grep --quiet --ignore-case aftertone
echo "ok: the gateway served the app"

for container in "$backend" "$gateway"; do
  if [ "$(docker exec "$container" id -u)" = 0 ]; then
    echo "$container runs as root" >&2
    exit 1
  fi
done
echo "ok: neither container runs as root"

# Cloud Run sends SIGTERM and kills the container 10 seconds later. 137 means it was killed.
for container in "$gateway" "$backend"; do
  docker stop --time 10 "$container" > /dev/null
  if [ "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 137 ]; then
    echo "$container ignored SIGTERM" >&2
    exit 1
  fi
done
echo "ok: both containers stop on SIGTERM"
