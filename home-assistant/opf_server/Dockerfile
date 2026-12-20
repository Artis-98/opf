FROM node:22-alpine
ARG BUILD_VERSION=0.3.2
ARG BUILD_ARCH
LABEL io.hass.version="${BUILD_VERSION}" io.hass.type="app" io.hass.arch="${BUILD_ARCH}"
RUN apk add --no-cache tzdata unzip
WORKDIR /app
# Pinned server payload, independent of the rotating desktop update feed.
ADD https://github.com/Artis-98/opf/releases/download/server-v0.3.2/opf-server-0.3.2.zip /tmp/opf.zip
RUN echo "583e06eb75c54ea8a6bbb1145bc3ecb2fb75c4b2083918b24fe3abdfb51a84a9  /tmp/opf.zip" | sha256sum -c - \
    && unzip -q /tmp/opf.zip -d /app \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm /tmp/opf.zip
COPY bootstrap.cjs /app/bootstrap.cjs
EXPOSE 7878
EXPOSE 8099
CMD ["node", "bootstrap.cjs"]
