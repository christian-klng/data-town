# Ein Image für alle Rollen: "web" (Standard), "worker" und die Betreiber-Sicht "operator".
#   docker run IMAGE web
#   docker run IMAGE worker
#   docker run IMAGE operator

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json vite.config.ts ./
COPY src ./src
COPY ui ./ui
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
# pg_dump und pg_restore für das Backup vor Migrationen und den Rollback (KONZEPT.md, Abschnitt 12).
# Die Hauptversion muss mindestens der des Datenbank-Images entsprechen (pgvector/pgvector:pg18).
RUN apk add --no-cache postgresql18-client \
 && mkdir -p /backups \
 && chown node:node /backups \
 && chmod 700 /backups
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
