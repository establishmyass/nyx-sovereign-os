# The image of Nyx for your own server.
# Runs strictly as non-root user `sovereign` (UID 10001) using the pure `@nyx-os/cli` binary.

FROM node:24-trixie-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@11.28.5 --activate

WORKDIR /app
COPY . .

RUN pnpm install --frozen-lockfile && pnpm run build

FROM node:24-trixie-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      openssh-client \
      ripgrep \
      bubblewrap \
      jq \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10001 sovereign \
  && useradd --uid 10001 --gid 10001 --home-dir /data/sovereign --create-home --shell /bin/bash sovereign

WORKDIR /app
# Her program belongs to root, so she can't change it. Her data is in /data/sovereign.
COPY --from=builder /app /app

ENV NODE_ENV=production
ENV NYX_HOME=/data/sovereign
# Where Nyx may change files without asking. Never point it at /app, which holds her own program.
ENV NYX_WORKSPACE=/data/sovereign/workspace
ENV NYX_CDP_URL=http://browser-vault:9222

RUN chmod +x /app/deploy/vps/entrypoint.sh /app/deploy/vps/install.sh /app/deploy/vps/sovereignctl

USER 10001:10001
VOLUME ["/data/sovereign"]
EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3080/api/health || exit 1

CMD ["/app/deploy/vps/entrypoint.sh"]
