FROM node:22-bookworm-slim AS build

ARG NEKRO_RELEASE_ID=0.0.0+local
ENV NEKRO_RELEASE_ID=${NEKRO_RELEASE_ID}

RUN apt-get update \
  && apt-get install --yes --no-install-recommends build-essential ca-certificates python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @nekro-nxt/server... --filter @nekro-nxt/web... run build
RUN pnpm --filter @nekro-nxt/server deploy --prod --legacy /release/server
# Keep the optional CLI out of the image. Both Linux architectures need the launcher and the ACP hook worker.
RUN cd /release/server && test -f dist/antigravity/hook-worker.mjs \
  && node --input-type=module -e "import {launcherPath} from '@deepseek-ai/node-addon-system/landlock-run'; import {accessSync, constants} from 'node:fs'; accessSync(launcherPath(),constants.X_OK)"

FROM node:22-bookworm-slim AS runtime

ARG NEKRO_RELEASE_ID=0.0.0+local

# fontconfig and a CJK font let extension SVG rendering (ctx.nxt.render.svg) draw Chinese text. ffmpeg is the
# "this device" provider of the media add-on, so media processing works without a download. The rest are common
# programs for agents' commands (#113); agents install more under /data/tools without root.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates tini fontconfig fonts-wqy-microhei ffmpeg \
    git curl python3 python3-venv python3-pip jq unzip zip xz-utils openssh-client procps ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system --gid 10001 nekro \
  && useradd --system --uid 10001 --gid nekro --home-dir /data --shell /usr/sbin/nologin nekro \
  && mkdir -p /data /opt/nekro/web/dist \
  && chown nekro:nekro /data

COPY --from=build --chown=root:root /release/server /opt/nekro/server
COPY --from=build --chown=root:root /workspace/apps/web/dist /opt/nekro/web/dist
COPY --from=build --chown=root:root /workspace/LICENSE /workspace/NOTICE /opt/nekro/
COPY --chown=root:root docker/entrypoint.sh /opt/nekro/entrypoint.sh
RUN chmod -R a=rX /opt/nekro
# The headless Chromium that loads and checks creation candidates' interfaces when no page is open, with the system
# libraries it needs; the installer is the server's own playwright-core. Permissions are set in the same layer so the
# browser is not stored twice.
RUN PLAYWRIGHT_BROWSERS_PATH=/opt/nekro/chromium PLAYWRIGHT_SKIP_BROWSER_GC=1 \
    node /opt/nekro/server/node_modules/playwright-core/cli.js install --with-deps chromium-headless-shell \
  && rm -rf /var/lib/apt/lists/* \
  && chmod -R a=rX /opt/nekro/chromium

# NEKRO_CONTAINER marks the official image: agents' commands then install their programs under /data/tools.
ENV NODE_ENV=production \
  NEKRO_CONTAINER=docker \
  NEKRO_DATA=/data \
  NEKRO_DIST_INDEX=/opt/nekro/web/dist/index.html \
  NEKRO_HOST=0.0.0.0 \
  NEKRO_PORT=4960 \
  NEKRO_RELEASE_ID=${NEKRO_RELEASE_ID} \
  NEKRO_VERIFICATION_BROWSER_ROOT=/opt/nekro/chromium

WORKDIR /data
# The entrypoint gives /data to NEKRO_UID:NEKRO_GID (default 10001, the nekro user) and drops to it.
EXPOSE 4960
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "require('node:https').get({hostname:'127.0.0.1',port:Number(process.env.NEKRO_PORT||4960),path:'/health/ready',rejectUnauthorized:false},r=>{const ok=r.statusCode===200;r.resume();r.on('end',()=>process.exit(ok?0:1))}).on('error',()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/nekro/entrypoint.sh"]
CMD ["node", "/opt/nekro/server/dist/main.mjs"]
