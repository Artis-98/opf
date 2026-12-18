FROM node:22-alpine
ARG BUILD_VERSION=0.2.15
ARG BUILD_ARCH
LABEL io.hass.version="${BUILD_VERSION}" io.hass.type="app" io.hass.arch="${BUILD_ARCH}"
RUN apk add --no-cache tzdata unzip
WORKDIR /app
# Pinned server payload, independent of the rotating desktop update feed.
ADD https://github.com/Artis-98/opf/releases/download/server-v0.2.15/opf-server-0.2.15.zip /tmp/opf.zip
RUN echo "1a5c2a911fe9d88d2a03a5fbd6068ed0212771050db812cca146a0b0bf076a35  /tmp/opf.zip" | sha256sum -c - \
    && unzip -q /tmp/opf.zip -d /app \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm /tmp/opf.zip
COPY bootstrap.cjs /app/bootstrap.cjs
EXPOSE 7878
EXPOSE 8099
CMD ["node", "bootstrap.cjs"]
