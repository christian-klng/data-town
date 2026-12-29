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
# Dazu Sicherheitsupdates für Alpine. npm und yarn braucht der Betrieb nicht, sie brächten nur eigene Lücken mit.
RUN apk upgrade --no-cache \
 && apk add --no-cache postgresql18-client \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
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
