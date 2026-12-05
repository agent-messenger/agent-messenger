# KakaoTalk desktop (official Windows build under Wine) on a headless X display,
# driven by `agent-kakaotalk-desktop` (Claude computer use).
#
# amd64 only: the KakaoTalk installer and app are 32-bit Windows binaries, which
# need Wine's i386 side. On an ARM host, run this image under amd64 emulation or
# use an amd64 node.
#
# Wine comes from WineHQ, not Ubuntu: KakaoTalk is Themida-protected, and under
# Ubuntu 24.04's wine 9.0 it stops at "An Error has occurred while loading imports.
# Wrong DLL present." WineHQ stable 11.0 starts it and shows the login screen.
FROM --platform=linux/amd64 ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=ko_KR.UTF-8 \
    LC_ALL=ko_KR.UTF-8 \
    TZ=Asia/Seoul \
    DISPLAY=:99 \
    SCREEN_GEOMETRY=1280x800x24 \
    WINEPREFIX=/data/wine \
    WINEDEBUG=-all \
    WINEDLLOVERRIDES="mscoree,mshtml=" \
    AGENT_MESSENGER_CONFIG_DIR=/data/agent-messenger

ARG WINE_VERSION=11.0.0.0~noble-1
RUN dpkg --add-architecture i386 \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip tini locales tzdata procps \
      xvfb openbox x11vnc xdotool xclip imagemagick x11-utils \
      fonts-nanum fonts-noto-cjk fonts-noto-color-emoji \
 && mkdir -pm755 /etc/apt/keyrings \
 && curl -fsSL https://dl.winehq.org/wine-builds/winehq.key -o /etc/apt/keyrings/winehq-archive.key \
 && curl -fsSL https://dl.winehq.org/wine-builds/ubuntu/dists/noble/winehq-noble.sources -o /etc/apt/sources.list.d/winehq-noble.sources \
 && apt-get update \
 && apt-get install -y --install-recommends \
      "winehq-stable=${WINE_VERSION}" "wine-stable=${WINE_VERSION}" \
      "wine-stable-amd64=${WINE_VERSION}" "wine-stable-i386:i386=${WINE_VERSION}" \
 && sed -i 's/^# *ko_KR.UTF-8/ko_KR.UTF-8/' /etc/locale.gen && locale-gen \
 && rm -rf /var/lib/apt/lists/*

# Bun runs the CLI straight from TypeScript.
ARG BUN_VERSION=1.4.5
RUN curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64-baseline.zip" -o /tmp/bun.zip \
 && unzip -q /tmp/bun.zip -d /tmp \
 && install -m 0755 /tmp/bun-linux-x64-baseline/bun /usr/local/bin/bun \
 && rm -rf /tmp/bun.zip /tmp/bun-linux-x64-baseline

WORKDIR /opt/agent-messenger
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY src ./src
COPY tsconfig.json ./
RUN printf '#!/bin/sh\nexec bun /opt/agent-messenger/src/platforms/kakaotalkdesktop/cli.ts "$@"\n' > /usr/local/bin/agent-kakaotalk-desktop \
 && chmod +x /usr/local/bin/agent-kakaotalk-desktop

COPY docker/kakaotalk-desktop/entrypoint.sh /usr/local/bin/kakaotalk-desktop-entrypoint
RUN chmod +x /usr/local/bin/kakaotalk-desktop-entrypoint \
 && useradd -m -u 1000 -s /bin/bash kakao 2>/dev/null || true \
 && mkdir -p /data && chown -R 1000:1000 /data

USER 1000
VOLUME ["/data"]
EXPOSE 5900 8787
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/kakaotalk-desktop-entrypoint"]
