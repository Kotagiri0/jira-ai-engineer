FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund
COPY Dockerfile.worker ./
COPY fixtures ./fixtures
COPY bin ./bin
COPY src ./src
COPY config/default.json ./config/default.json
COPY scenarios ./scenarios
ARG JAI_REVISION
ENV JAI_REVISION=$JAI_REVISION
CMD ["node", "bin/jai.js", "panel"]
