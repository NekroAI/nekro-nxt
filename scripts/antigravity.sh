#!/bin/bash
# Build only from the public Linux release and the Node CA bundle. No repository build context.
set -euo pipefail
image=nxt-agy:local
profile=${NEKRO_ANTIGRAVITY_PROFILE:-nxt-agy-profile}
label=ai.nekro.nxt=antigravity
[[ "$profile" =~ ^nxt-agy-profile(-[a-z0-9_-]{1,48})?$ ]] || { echo '账号卷名称无效。' >&2; exit 1; }
case "${1:-}" in
  prepare) ;;
  lab-prepare) image=nxt-agy-lab:local; profile=nxt-agy-lab-profile; label=ai.nekro.nxt=acp-lab ;;
  login|usage)
    docker volume ls --filter "label=$label" --format '{{.Name}}' | grep -Fxq "$profile" || { echo '请先运行 prepare。' >&2; exit 1; }
    args=(run --rm -it --pull=never --read-only --env HOME=/profile --tmpfs /tmp:rw,size=256m --cap-drop ALL --security-opt=no-new-privileges --mount "type=volume,src=$profile,dst=/profile")
    if [[ "$1" = login ]]; then exec docker "${args[@]}" "$image" --login; fi
    exec docker "${args[@]}" --entrypoint /usr/local/bin/agy "$image" usage ;;
  *) echo '用法：bash scripts/antigravity.sh prepare|login|usage' >&2; exit 1 ;;
esac
case "$(docker info --format '{{.Architecture}}')" in
  arm64|aarch64) arch=arm64 ;;
  amd64|x86_64) arch=x64 ;;
  *) echo '需要 Linux arm64 或 amd64 容器。' >&2; exit 1 ;;
esac
release="$(cd "$(dirname "$0")/../apps/server/src/antigravity" && pwd)/release.ts"
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
cd "$build"
manifest=$(node -e 'console.log(require(process.argv[1]).manifestUrl("linux",process.argv[2]))' "$release" "$arch")
curl -fsS --max-time 30 "$manifest" -o manifest.json
node -e '
const {version, url}=require(process.argv[1]).cliRelease.parse(require("./manifest.json"))
console.log("Antigravity CLI", version)
require("node:fs").writeFileSync("url",url)
' "$release"
curl -fsS --retry 2 "$(cat url)" -o agy.tar.gz
node -e '
const {createHash}=require("node:crypto")
const {readFileSync}=require("node:fs")
if(createHash("sha512").update(readFileSync("agy.tar.gz")).digest("hex")!==require("./manifest.json").sha512) throw Error("agy 校验失败。")
'
tar xzf agy.tar.gz antigravity
node -p "require('node:tls').rootCertificates.join('\\n')" > ca.crt
docker build --network=none --iidfile candidate -f - . <<'DOCKERFILE'
FROM ubuntu:noble
COPY ca.crt /etc/ssl/certs/ca-certificates.crt
COPY --chmod=755 antigravity /usr/local/bin/agy
RUN mkdir -p /profile/.gemini/antigravity-cli && chown -R 1000:1000 /profile
USER 1000:1000
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/agy","acp","--disable-telemetry","--include-default-customizations=false"]
DOCKERFILE
# Check the actual ACP capabilities offline before replacing a working image.
candidate=$(cat candidate)
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' |
  docker run --rm -i --pull=never --network none --read-only --tmpfs /tmp --tmpfs /profile:uid=1000,gid=1000 --env HOME=/profile "$candidate" --process-per-session |
  node -e 'require(process.argv[1]).acpHandshake.parse(JSON.parse(require("node:fs").readFileSync(0,"utf8")).result)' "$release"
docker tag "$candidate" "$image"
docker volume create --label "$label" "$profile"
docker volume ls --filter "label=$label" --format '{{.Name}}' | grep -Fxq "$profile" || { echo '同名卷不属于此引擎。' >&2; exit 1; }
