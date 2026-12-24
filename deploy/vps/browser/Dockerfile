# Persistent Chromium Browser Vault with Xvfb + x11vnc + noVNC live takeover.
# CDP port 9222 stays strictly on the internal Docker bridge; noVNC port 6080
# is exposed only behind Caddy authentication or a Tailscale tailnet.

FROM debian:trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      curl \
      fonts-liberation \
      fonts-noto-cjk \
      novnc \
      socat \
      websockify \
      x11vnc \
      xvfb \
      procps \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10002 vault \
  && useradd --uid 10002 --gid 10002 --home-dir /data/browser-profile --create-home --shell /bin/bash vault \
  && mkdir -p /data/browser-profile \
  && chown -R 10002:10002 /data/browser-profile

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0755 /usr/local/bin/entrypoint.sh

USER 10002:10002
VOLUME ["/data/browser-profile"]
EXPOSE 6080 9222

CMD ["/usr/local/bin/entrypoint.sh"]
