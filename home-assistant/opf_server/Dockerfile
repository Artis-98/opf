FROM node:22-alpine
ARG BUILD_VERSION=0.3.0
ARG BUILD_ARCH
LABEL io.hass.version="${BUILD_VERSION}" io.hass.type="app" io.hass.arch="${BUILD_ARCH}"
RUN apk add --no-cache tzdata unzip
WORKDIR /app
# Pinned server payload, independent of the rotating desktop update feed.
ADD https://github.com/Artis-98/opf/releases/download/server-v0.3.0/opf-server-0.3.0.zip /tmp/opf.zip
RUN echo "16953fb2211d1aa8cc1ba4763864cc5986b45f58fea2a1758d6571aa5e8980ae  /tmp/opf.zip" | sha256sum -c - \
    && unzip -q /tmp/opf.zip -d /app \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm /tmp/opf.zip
COPY bootstrap.cjs /app/bootstrap.cjs
EXPOSE 7878
EXPOSE 8099
CMD ["node", "bootstrap.cjs"]
