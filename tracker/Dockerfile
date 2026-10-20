# Official Node image; update the digest deliberately alongside tracker checks.
FROM node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
# Only the server entry point is used. Native client/optional accelerators and
# package lifecycle scripts are unnecessary for WebSocket tracker operation.
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force

FROM dependencies AS test
COPY server.mjs healthcheck.mjs test.mjs ./
USER node
CMD ["node", "--test", "test.mjs"]

FROM node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS runtime
ENV NODE_ENV=production PORT=8000 DEBUG=""
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json server.mjs healthcheck.mjs ./
USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["node", "healthcheck.mjs"]
CMD ["node", "server.mjs"]
