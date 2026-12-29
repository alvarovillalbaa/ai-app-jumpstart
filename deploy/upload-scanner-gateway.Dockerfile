FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
COPY --chown=node:node deploy/upload-scanner-gateway.mjs ./server.mjs
ENV NODE_ENV=production PORT=8081
USER node
EXPOSE 8081
CMD ["node", "server.mjs"]
