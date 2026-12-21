FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370
WORKDIR /app
COPY --chown=node:node deploy/upload-scanner-gateway.mjs ./server.mjs
ENV NODE_ENV=production PORT=8081
USER node
EXPOSE 8081
CMD ["node", "server.mjs"]
