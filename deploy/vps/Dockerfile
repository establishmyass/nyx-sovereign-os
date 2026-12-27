# The images for your own server.
# `runtime` is Nyx herself. She runs as a user without rights (10001).
# `workspace` is where she runs programs and keeps files. It holds nothing of hers, and her programs run as another user (10003). Each plugin's program has a user of its own there.
# `browser` is her Chromium, as a third user (10002).
# `desktop` is a screen of her own with a few programs, off until the owner turns it on ("nyx desktop on"). It runs as the user of her workspace, because it shows the same files, and it has no network.
# `egress` is the router that the first three go through when the owner turned it on ("nyx egress on"), as a user of its own (10004).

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

FROM node:24-trixie-slim AS workspace

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      file \
      git \
      iproute2 \
      jq \
      less \
      nftables \
      openssh-client \
      procps \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      sqlite3 \
      unzip \
      xz-utils \
      zip \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10003 nyx \
  && useradd --uid 10003 --gid 10003 --home-dir /var/lib/nyx-workspace/home --no-create-home --shell /bin/bash nyx \
  && mkdir -p /workspace /data/sovereign \
  && chown 10003:10003 /workspace \
  # A login shell starts with a path of its own, which knows nothing of what she installed for herself.
  && echo 'export PATH="$HOME/.local/bin:$PATH"' > /etc/profile.d/nyx.sh \
  # Without a name Git takes no commit. What a project itself names counts more.
  && git config --system user.name Nyx && git config --system user.email nyx@localhost \
  # Old chats and plans name her files by the place where they were before.
  && ln -s /workspace /data/sovereign/workspace

COPY deploy/vps/workspace/close-network deploy/vps/workspace/try-network deploy/vps/egress/through /usr/local/lib/nyx/
COPY deploy/vps/egress/ssh.conf /etc/ssh/ssh_config.d/nyx-way-out.conf
COPY deploy/vps/workspace/entrypoint.sh /usr/local/lib/nyx/entrypoint.sh
COPY deploy/vps/workspace/apt-get /usr/local/bin/apt-get
RUN ln -s apt-get /usr/local/bin/apt && ln -s apt-get /usr/local/bin/sudo
COPY --from=builder /app/LICENSE /app/NOTICE /app/
COPY --from=builder /app/packages/kernel /app/packages/kernel
COPY --from=builder /app/packages/memory /app/packages/memory
COPY --from=builder /app/packages/workspace /app/packages/workspace

WORKDIR /workspace
CMD ["/usr/local/lib/nyx/entrypoint.sh"]

FROM node:24-trixie-slim AS browser

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      fonts-liberation \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      iproute2 \
      nftables \
      python3 \
      xvfb \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10002 vault \
  && useradd --uid 10002 --gid 10002 --home-dir /data/browser-profile --create-home --shell /bin/sh vault \
  && mkdir -p /data/files && chown 10002:10002 /data/files \
  && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

COPY deploy/vps/workspace/close-network deploy/vps/workspace/try-network /usr/local/lib/nyx/
COPY deploy/vps/browser/entrypoint.sh /usr/local/lib/nyx/entrypoint.sh
COPY deploy/vps/browser/policies.json /etc/chromium/policies/managed/nyx.json
COPY --from=builder /app/LICENSE /app/NOTICE /app/
COPY --from=builder /app/packages/browser /app/packages/browser

CMD ["/usr/local/lib/nyx/entrypoint.sh"]

FROM node:24-trixie-slim AS desktop

RUN apt-get update && apt-get install -y --no-install-recommends \
      adwaita-icon-theme \
      at-spi2-core \
      dbus-daemon \
      fonts-liberation \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      libreoffice-calc \
      libreoffice-gtk3 \
      libreoffice-writer \
      mousepad \
      openbox \
      thunar \
      xvfb \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10003 nyx \
  && useradd --uid 10003 --gid 10003 --home-dir /workspace --no-create-home --shell /bin/sh nyx \
  && mkdir -p /data/desktop /workspace && chown 10003:10003 /workspace \
  # Only what somebody would open. The rest are parts of these programs.
  && cd /usr/share/applications && rm -f libreoffice-startcenter.desktop org.xfce.mousepad-settings.desktop thunar-bulk-rename.desktop thunar-settings.desktop \
  && mkdir -p /app && echo '{ "type": "module" }' > /app/package.json

COPY LICENSE NOTICE /app/
COPY apps/desktop/src/computer /app/apps/desktop/src/computer
COPY deploy/vps/desktop /app/deploy/vps/desktop
RUN sed "s/VERSION/$(dpkg-query -W -f '${source:Upstream-Version}' libreoffice-core | cut -d. -f1,2)/" /app/deploy/vps/desktop/office.xcd > /usr/lib/libreoffice/share/registry/nyx.xcd

CMD ["/app/deploy/vps/desktop/entrypoint.sh"]

FROM golang:1.25-alpine AS egress-builder

WORKDIR /src
COPY sidecars/egress/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /nyx-egress .

FROM scratch AS egress

COPY --from=egress-builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=egress-builder /nyx-egress /nyx-egress
COPY LICENSE NOTICE /

ENTRYPOINT ["/nyx-egress"]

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
COPY deploy/vps/egress/through /usr/local/lib/nyx/through
COPY deploy/vps/egress/ssh.conf /etc/ssh/ssh_config.d/nyx-way-out.conf
# Her program belongs to root, so she can't change it. Her data is in /data/sovereign.
COPY --from=builder /app /app

ENV NODE_ENV=production
ENV NYX_HOME=/data/sovereign
# Without the container for her workspace. Never point it at /app, which holds her own program.
ENV NYX_WORKSPACE=/data/sovereign/workspace

RUN chmod +x /app/deploy/vps/entrypoint.sh /app/deploy/vps/install.sh /app/deploy/vps/sovereignctl

USER 10001:10001
VOLUME ["/data/sovereign"]
EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3080/api/health || exit 1

CMD ["/app/deploy/vps/entrypoint.sh"]
