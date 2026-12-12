FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node fleet ./fleet
RUN mkdir -p /app/var/fleet && chown -R node:node /app/var
USER node
ENV FLEET_ADMIN_HOST=0.0.0.0 FLEET_WORKER_HOST=0.0.0.0 FLEET_DIR=/app/var/fleet
EXPOSE 7480 7481
CMD ["node","fleet/server.mjs"]
