# SPDX-License-Identifier: AGPL-3.0-or-later
# Uses the same maintained Debian utilities as exashox/kleinclaw 8559dea's
# Home Assistant browser add-on, without HA dependencies or sandbox bypass.
FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates chromium chromium-sandbox fluxbox fonts-liberation \
      fonts-noto-color-emoji novnc python3 socat tini websockify \
      x11-utils x11vnc xvfb \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 browser \
 && useradd --uid 10001 --gid 10001 --create-home --shell /bin/bash browser \
 && install -d -o browser -g browser -m 0700 /home/browser/profile

COPY --chmod=0555 browser_safety.py /usr/local/bin/browser_safety.py
COPY --chmod=0555 entrypoint.sh /usr/local/bin/kleinclaw-browser
COPY --chmod=0555 smoke-about-blank.sh /usr/local/bin/kleinclaw-browser-smoke
USER 10001:10001
ENV HOME=/home/browser DISPLAY=:99 KLEINCLAW_NO_SANDBOX=0
WORKDIR /home/browser
# Publish these ONLY to host loopback (see README); CDP has full browser power.
EXPOSE 6080 9223
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/kleinclaw-browser"]
