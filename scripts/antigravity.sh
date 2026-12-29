#!/bin/bash
# Build only from the public Linux release and the Node CA bundle. No repository build context.
set -euo pipefail
image=nxt-agy:1.6.5
profile=${NEKRO_ANTIGRAVITY_PROFILE:-nxt-agy-profile}
label=ai.nekro.nxt=antigravity
[[ "$profile" =~ ^nxt-agy-profile(-[a-z0-9_-]{1,48})?$ ]] || { echo '账号卷名称无效。' >&2; exit 1; }
case "${1:-}" in
  prepare) ;;
  lab-prepare) image=nxt-agy-lab:1.6.5; profile=nxt-agy-lab-profile; label=ai.nekro.nxt=acp-lab ;;
  login|usage)
    docker volume ls --filter "label=$label" --format '{{.Name}}' | grep -Fxq "$profile" || { echo '请先运行 prepare。' >&2; exit 1; }
    args=(run --rm -it --pull=never --read-only --env HOME=/profile --tmpfs /tmp:rw,size=256m --cap-drop ALL --security-opt=no-new-privileges --mount "type=volume,src=$profile,dst=/profile")
    if [[ "$1" = login ]]; then exec docker "${args[@]}" "$image" --login; fi
    exec docker "${args[@]}" --entrypoint /usr/local/bin/agy "$image" usage ;;
  *) echo '用法：bash scripts/antigravity.sh prepare|login|usage' >&2; exit 1 ;;
esac
case "$(docker info --format '{{.Architecture}}')" in
  arm64|aarch64) platform=linux_arm64 ;;
  amd64|x86_64) platform=linux_amd64 ;;
  *) echo '需要 Linux arm64 或 amd64 容器。' >&2; exit 1 ;;
esac
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
cd "$build"
curl -fsSL "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/$platform.json" -o manifest.json
node -e '
const {version, url, sha512}=require("./manifest.json")
if (version !== "1.6.5" || !url.startsWith("https://storage.googleapis.com/antigravity-public/antigravity-cli/") || !/^[a-f0-9]{128}$/.test(sha512)) throw Error("请重新核对 agy 版本和下载来源。")
require("node:fs").writeFileSync("url",url)
'
curl -fsSL --retry 2 "$(cat url)" -o agy.tar.gz
node -e '
const {createHash}=require("node:crypto")
const {readFileSync}=require("node:fs")
if(createHash("sha512").update(readFileSync("agy.tar.gz")).digest("hex")!==require("./manifest.json").sha512) throw Error("agy 校验失败。")
'
tar xzf agy.tar.gz antigravity
node -p "require('node:tls').rootCertificates.join('\\n')" > ca.crt
docker build --network=none -t "$image" -f - . <<'DOCKERFILE'
FROM ubuntu:noble
COPY ca.crt /etc/ssl/certs/ca-certificates.crt
COPY --chmod=755 antigravity /usr/local/bin/agy
RUN mkdir -p /profile/.gemini/antigravity-cli && chown -R 1000:1000 /profile
USER 1000:1000
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/agy","acp","--disable-telemetry","--include-default-customizations=false"]
DOCKERFILE
docker volume create --label "$label" "$profile"
docker volume ls --filter "label=$label" --format '{{.Name}}' | grep -Fxq "$profile" || { echo '同名卷不属于此引擎。' >&2; exit 1; }
