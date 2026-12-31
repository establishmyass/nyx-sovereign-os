# Base images pinned by digest. Node 24 trixie-slim and Go 1.26.12 alpine.
# `runtime` is Nyx herself. She runs as a user without rights (10001).
# `workspace` is where she runs programs and keeps files. It holds nothing of hers, and her programs run as another user (10003). Each plugin's program has a user of its own there.
# `browser` is her Chromium, as a third user (10002).
# `desktop` is a screen of her own with a few programs, off until the owner turns it on ("nyx desktop on"). It runs as the user of her workspace, because it shows the same files, and it has no network.
# `egress` is the router that the first three go through when the owner turned it on ("nyx egress on"), as a user of its own (10004).

FROM docker.io/library/node@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global --ignore-scripts --no-audit --no-fund pnpm@11.28.5

WORKDIR /app
COPY . .

RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm run build && node scripts/stage-runtime.mjs /runtime

FROM docker.io/library/node@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS workspace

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
  && mkdir -p /workspace /data/sovereign /etc/ssh/ssh_config.d \
  && chown 10003:10003 /workspace \
  # A login shell starts with a path of its own, which knows nothing of what she installed for herself.
  && echo 'export PATH="$HOME/.local/bin:$PATH"' > /etc/profile.d/nyx.sh \
  # Without a name Git takes no commit. What a project itself names counts more.
  && git config --system user.name Nyx && git config --system user.email nyx@localhost \
  # Old chats and plans name her files by the place where they were before.
  && ln -s /workspace /data/sovereign/workspace

COPY --chmod=0755 deploy/vps/workspace/close-network deploy/vps/workspace/try-network deploy/vps/egress/through /usr/local/lib/nyx/
COPY --chmod=0644 deploy/vps/egress/ssh.conf /etc/ssh/ssh_config.d/nyx-way-out.conf
COPY --chmod=0755 deploy/vps/workspace/entrypoint.sh /usr/local/lib/nyx/entrypoint.sh
COPY --chmod=0755 deploy/vps/workspace/apt-get /usr/local/bin/apt-get
RUN ln -s apt-get /usr/local/bin/apt && ln -s apt-get /usr/local/bin/sudo
COPY --from=builder /runtime/LICENSE /runtime/NOTICE /app/
COPY --from=builder /runtime/packages/kernel /app/packages/kernel
COPY --from=builder /runtime/packages/memory /app/packages/memory
COPY --from=builder /runtime/packages/workspace /app/packages/workspace

WORKDIR /workspace
CMD ["/usr/local/lib/nyx/entrypoint.sh"]

FROM workspace AS offline
# No application state, no network and no account credentials in this stage.
CMD ["sh", "-ec", "chown 10003:10001 /run/nyx-offline && chmod 0750 /run/nyx-offline && exec setpriv --clear-groups --reuid=10003 --regid=10001 --inh-caps=-all -- node --disable-sigusr1 /app/packages/workspace/dist/door/offline.js"]

FROM docker.io/library/node@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS browser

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
  # BuildKit also applies COPY --chmod to missing parent directories.
  && mkdir -p /etc/chromium/policies/managed \
  && mkdir -p /data/files && chown 10002:10002 /data/files \
  && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

COPY --chmod=0755 deploy/vps/workspace/close-network deploy/vps/workspace/try-network /usr/local/lib/nyx/
COPY --chmod=0755 deploy/vps/browser/entrypoint.sh /usr/local/lib/nyx/entrypoint.sh
COPY --chmod=0644 deploy/vps/browser/policies.json /etc/chromium/policies/managed/nyx.json
COPY --from=builder /runtime/LICENSE /runtime/NOTICE /app/
COPY --from=builder /runtime/packages/browser /app/packages/browser

CMD ["/usr/local/lib/nyx/entrypoint.sh"]

FROM docker.io/library/node@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS desktop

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

COPY --chmod=0644 LICENSE NOTICE /app/
COPY apps/desktop/src/computer /app/apps/desktop/src/computer
COPY deploy/vps/desktop /app/deploy/vps/desktop
# The desktop drops privileges before loading its JavaScript. Checkouts may have been made with umask 077.
RUN chmod -R u=rwX,go=rX /app/apps /app/deploy \
  && chmod 0755 /app/deploy/vps/desktop/entrypoint.sh \
  && sed "s/VERSION/$(dpkg-query -W -f '${source:Upstream-Version}' libreoffice-core | cut -d. -f1,2)/" /app/deploy/vps/desktop/office.xcd > /usr/lib/libreoffice/share/registry/nyx.xcd

CMD ["/app/deploy/vps/desktop/entrypoint.sh"]

FROM docker.io/library/golang@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS egress-builder

WORKDIR /src
COPY sidecars/egress/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /nyx-egress .

FROM scratch AS egress

COPY --from=egress-builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=egress-builder --chmod=0755 /nyx-egress /nyx-egress
COPY --chmod=0644 LICENSE NOTICE /

ENTRYPOINT ["/nyx-egress"]

FROM docker.io/library/node@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      openssh-client \
      ripgrep \
      bubblewrap \
      jq \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /etc/ssh/ssh_config.d \
  && groupadd --gid 10001 sovereign \
  && useradd --uid 10001 --gid 10001 --home-dir /data/sovereign --create-home --shell /bin/bash sovereign

WORKDIR /app
COPY --chmod=0755 deploy/vps/egress/through /usr/local/lib/nyx/through
COPY --chmod=0644 deploy/vps/egress/ssh.conf /etc/ssh/ssh_config.d/nyx-way-out.conf
# Her program belongs to root, so she can't change it. Her data is in /data/sovereign.
COPY --from=builder /runtime /app

ENV NODE_ENV=production
ENV NYX_HOME=/data/sovereign
# Without the container for her workspace. Never point it at /app, which holds her own program.
ENV NYX_WORKSPACE=/data/sovereign/workspace

USER 10001:10001
VOLUME ["/data/sovereign"]
EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3080/api/health || exit 1

CMD ["/app/deploy/vps/entrypoint.sh"]
