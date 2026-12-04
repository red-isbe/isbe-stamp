# syntax=docker/dockerfile:1

# --- Build: compile TypeScript and keep only production dependencies ---
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# --- Runtime: minimal image, non-root, local record in a volume ---
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    OPERATOR_PORT=8080 \
    PUBLIC_PORT=8081 \
    DATA_DIR=/data
WORKDIR /app

# Security fixes Alpine has published since the pinned base image was built, and no package
# managers: Stamp runs `node` only (start, healthcheck, setup script), so npm, npx, corepack and
# yarn, and the vulnerable modules they bundle, are not shipped. Only in this stage: the build
# stage needs npm and is discarded. apk upgrade takes the repository's packages at build time,
# so two builds of the same commit can differ (CONTRIBUTING.md, Reproducibility of the image).
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* \
    && rm -rf /root/.npm /tmp/*

# The local evidence record lives outside the image so updates never lose it
RUN mkdir -p /data && chown node:node /data

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node public ./public
# Only the setup script (docker compose run --rm setup): release and developer scripts stay out.
COPY --chown=node:node scripts/setup.mjs ./scripts/setup.mjs
# Licence and notices travel with the image (Apache License 2.0, section 4).
COPY LICENSE NOTICE ./

# OCI metadata, last so a new version or commit never invalidates the layers above. The release
# workflow sets version and revision to the tag and the commit.
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="ISBE Stamp" \
      org.opencontainers.image.description="Registers PDF evidence on the ISBE network and stamps it with a verification QR code" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="https://github.com/red-isbe/isbe-stamp" \
      org.opencontainers.image.licenses="Apache-2.0"
USER node
VOLUME ["/data"]
# 8080: operator UI and API (internal network only). 8081: public evidence endpoint.
EXPOSE 8080 8081

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + process.env.OPERATOR_PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "dist/main.js"]
