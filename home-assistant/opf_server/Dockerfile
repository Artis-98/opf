FROM node:22-alpine
ARG BUILD_VERSION=0.2.4
ARG BUILD_ARCH
LABEL io.hass.version="${BUILD_VERSION}" io.hass.type="app" io.hass.arch="${BUILD_ARCH}"
RUN apk add --no-cache tzdata unzip
WORKDIR /app
# Pinned server payload, independent of the rotating desktop update feed.
ADD https://github.com/Artis-98/opf/releases/download/server-v0.2.4/opf-server-0.2.4.zip /tmp/opf.zip
RUN echo "bef7fd9e6624491979783d59fc16d0735ea388af0ec4b7396e760da366e50fb0  /tmp/opf.zip" | sha256sum -c - \
    && unzip -q /tmp/opf.zip -d /app \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm /tmp/opf.zip
COPY bootstrap.cjs /app/bootstrap.cjs
EXPOSE 7878
CMD ["node", "bootstrap.cjs"]
