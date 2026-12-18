FROM node:22-alpine
ARG BUILD_VERSION=0.2.10
ARG BUILD_ARCH
LABEL io.hass.version="${BUILD_VERSION}" io.hass.type="app" io.hass.arch="${BUILD_ARCH}"
RUN apk add --no-cache tzdata unzip
WORKDIR /app
# Pinned server payload, independent of the rotating desktop update feed.
ADD https://github.com/Artis-98/opf/releases/download/server-v0.2.10/opf-server-0.2.10.zip /tmp/opf.zip
RUN echo "e12cca22ac4866cbab969f4068a0b3657cfcc2293a9e66509ff13d389a98aab3  /tmp/opf.zip" | sha256sum -c - \
    && unzip -q /tmp/opf.zip -d /app \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm /tmp/opf.zip
COPY bootstrap.cjs /app/bootstrap.cjs
EXPOSE 7878
EXPOSE 8099
CMD ["node", "bootstrap.cjs"]
