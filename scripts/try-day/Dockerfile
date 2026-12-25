# A computer for a trial day: Node, a browser, a mail server and a calendar server. Nothing in it is anybody's real data.
FROM node:24-bookworm
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq dovecot-imapd radicale openssl chromium >/dev/null \
  && useradd --system mailbox
