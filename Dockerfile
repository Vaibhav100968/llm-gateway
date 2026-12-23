# One image for all three services. Compose and Kubernetes pick which one runs.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev
# Bake the embedding model in, so pods start without downloading it.
RUN node -e "import('./dist/gateway/embed.js').then(m => m.loadEmbedder('.models'))"

FROM node:24-slim AS dashboard
WORKDIR /app
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci
COPY dashboard ./
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/.models ./.models
COPY --from=dashboard --chown=node:node /app/dist ./dashboard/dist
USER node
CMD ["node", "dist/gateway/main.js"]
