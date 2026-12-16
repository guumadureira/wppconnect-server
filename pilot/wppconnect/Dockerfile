FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation tini gosu \
 && rm -rf /var/lib/apt/lists/* && npm install --global pnpm@10.28.0
ENV PUPPETEER_SKIP_DOWNLOAD=true GROUP_PILOT_CHROME_PATH=/usr/bin/chromium GROUP_PILOT_PRIVATE_DIR=/data/groups
WORKDIR /app/pilot/wppconnect
COPY pilot/wppconnect/package.json pilot/wppconnect/pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile && node -e "require('@wppconnect-team/wppconnect')"
COPY group-pilot.mjs group-history.mjs contact-phone.mjs /app/
COPY pilot/wppconnect/collector.mjs ./
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["sh","-ec","grep -qs ' /data ' /proc/mounts || { echo 'Disco persistente ausente'; exit 1; }; install -d -m 700 -o node -g node /data/groups; exec gosu node node collector.mjs"]
