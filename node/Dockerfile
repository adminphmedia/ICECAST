FROM ubuntu:26.04 AS build
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      git ca-certificates build-essential cmake pkg-config autoconf automake libtool \
      libxml2-dev libxslt1-dev libvorbis-dev libogg-dev libtheora-dev libspeex-dev libcurl4-openssl-dev libssl-dev \
 && rm -rf /var/lib/apt/lists/*

# The Ubuntu package has HE-AAC (SBR/PS) removed, so HE-AAC profiles need the full library.
# FDK AAC has its own licence and AAC patents may apply: see docs before commercial use.
FROM build AS fdk
RUN git clone -q --depth 1 -b v2.0.3 https://github.com/mstorsjo/fdk-aac /src \
 && cmake -S /src -B /b -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local -DCMAKE_INSTALL_LIBDIR=lib >/dev/null \
 && cmake --build /b -j"$(nproc)" >/dev/null && DESTDIR=/out cmake --install /b >/dev/null

FROM build AS kh
RUN git clone -q --depth 1 -b kh32 https://github.com/karlheyes/icecast-kh /src && cd /src \
 && CFLAGS="-O2 -fcommon" ./configure --prefix=/opt/icecast-kh >/dev/null && make -s -j"$(nproc)" >/dev/null && make -s DESTDIR=/out install >/dev/null

# Icecast from the Ubuntu source package plus our fixes (see the header of the patch).
FROM build AS icecast
RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/ubuntu.sources && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends dpkg-dev fakeroot \
 && DEBIAN_FRONTEND=noninteractive apt-get build-dep -y --no-install-recommends icecast2
COPY icecast-patches /patches
RUN mkdir /src && cd /src && apt-get source icecast2 && cd icecast2-*/ && for p in /patches/*.patch; do patch -p1 < "$p" || exit 1; done \
 && DEB_BUILD_OPTIONS="nocheck parallel=$(nproc)" dpkg-buildpackage -b -uc -us >/tmp/build.log 2>&1 || { tail -40 /tmp/build.log; exit 1; } \
 && mkdir /out && dpkg-deb -x /src/icecast2_*.deb /out

# Mastering tool for processing by the server itself (GPL-3.0). Only the plugin without a window is built.
FROM build AS masterme
RUN git clone -q --depth 1 --recurse-submodules --shallow-submodules -b 1.3.1 https://github.com/trummerschlunk/master_me /src && cd /src \
 && { make build/BuildInfo1.hpp build/BuildInfo2.hpp build/Logo.hpp >/dev/null 2>&1 || true; } && make -s -C plugin ladspa HAVE_OPENGL=false >/dev/null \
 && mkdir -p /out && cp "$(find . -name 'master_me*ladspa.so' | head -1)" /out/master_me-ladspa.so

FROM node:22-bookworm-slim AS deps
WORKDIR /agent
COPY agent/package.json agent/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM ubuntu:26.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      icecast2 liquidsoap ffmpeg fdkaac ca-certificates curl tini media-types tzdata mtr-tiny \
 && rm -rf /var/lib/apt/lists/*
COPY --from=fdk /out/usr/local/lib/ /usr/local/lib/
COPY --from=icecast /out/usr/bin/icecast2 /usr/bin/icecast2
COPY --from=kh /out/opt/icecast-kh /opt/icecast-kh
COPY --from=masterme /out/master_me-ladspa.so /usr/lib/ladspa/master_me-ladspa.so
RUN ldconfig && groupadd -g 10001 orca && useradd -u 10001 -g 10001 -M -d /data -s /usr/sbin/nologin orca
COPY orca.liq /opt/orca/orca.liq
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /agent/node_modules /opt/orca/node/agent/node_modules
COPY agent/package.json /opt/orca/node/agent/
COPY agent/src /opt/orca/node/agent/src
COPY entrypoint.sh /opt/orca/entrypoint.sh
RUN mkdir -p /data && chown orca:orca /data
USER orca
WORKDIR /data
VOLUME /data
HEALTHCHECK --interval=30s --start-period=60s CMD test $(($(date +%s) - $(stat -c %Y /data/agent/alive))) -lt 60
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/orca/entrypoint.sh"]
