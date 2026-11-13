FROM node:26.13.1-alpine3.23
WORKDIR /app
RUN npm install --no-save --omit=dev ws@8.23.0
COPY tracker.mjs .
USER node
CMD ["node", "--max-old-space-size=48", "tracker.mjs"]
