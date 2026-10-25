FROM node:26.12.1-alpine3.23
WORKDIR /app
RUN npm install --no-save --omit=dev ws@8.22.0
COPY tracker.mjs .
USER node
CMD ["node", "--max-old-space-size=48", "tracker.mjs"]
