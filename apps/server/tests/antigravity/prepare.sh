#!/bin/bash
# Build only from the public Linux release and the Node CA bundle. No repository build context.
set -euo pipefail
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
docker build --network=none -t nxt-agy-lab:1.6.5 -f - . <<'DOCKERFILE'
FROM ubuntu:noble
COPY ca.crt /etc/ssl/certs/ca-certificates.crt
COPY --chmod=755 antigravity /usr/local/bin/agy
RUN mkdir -p /profile/.gemini/antigravity-cli && chown -R 1000:1000 /profile
USER 1000:1000
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/agy","acp","--disable-telemetry","--include-default-customizations=false"]
DOCKERFILE
docker volume create --label ai.nekro.nxt=acp-lab nxt-agy-lab-profile
