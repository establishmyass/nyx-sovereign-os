# A computer for a trial day: Node, a browser, a mail server and a calendar server. Nothing in it is anybody's real data.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq dovecot-imapd radicale openssl chromium >/dev/null \
  && useradd --system mailbox
