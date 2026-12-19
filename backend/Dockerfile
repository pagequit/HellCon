FROM node:26.15.1-alpine3.25
WORKDIR /app
RUN npm install --no-save --omit=dev ws@8.23.4
COPY tracker.mjs .
USER node
CMD ["node", "--max-old-space-size=48", "tracker.mjs"]
