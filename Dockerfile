# Ein Image für beide Rollen: "web" (Standard) und "worker".
#   docker run IMAGE web
#   docker run IMAGE worker

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json vite.config.ts ./
COPY src ./src
COPY ui ./ui
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
ARG APP_VERSION=dev
ENV NODE_ENV=production \
    APP_VERSION=${APP_VERSION}
LABEL org.opencontainers.image.title="data-town" \
      org.opencontainers.image.version="${APP_VERSION}"
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
USER node
EXPOSE 3000
ENTRYPOINT ["node", "dist/main.js"]
CMD ["web"]
