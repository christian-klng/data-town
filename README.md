# Data Town

Data Town legt fest, was KI-Werkzeuge wie Claude und ChatGPT in den Daten eines Unternehmens lesen und schreiben dürfen. Sie verbinden sich über MCP, jeder Zugriff steht im Protokoll.

**Quellen:** E-Mail (IMAP), Exchange, Nextcloud, GitHub, Notion, Miro, Microsoft Teams und Datenbanken.

## Installation

Sie brauchen:

- einen Server mit Docker und Docker Compose v2 (amd64 oder arm64), etwa 1 GB freiem Arbeitsspeicher und 5 GB Platte,
- eine Domain, die auf den Server zeigt. Port 80 und 443 sind aus dem Internet erreichbar, das HTTPS-Zertifikat kommt dann von selbst.

**1. Vorlage laden**

```bash
mkdir data-town && cd data-town
curl -fsSLO https://raw.githubusercontent.com/christian-klng/data-town/main/deploy/docker/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/christian-klng/data-town/main/deploy/docker/.env.example -o .env
```

**2. Passwort und Hauptschlüssel erzeugen**

```bash
chmod 600 .env
sed -i "s/^POSTGRES_PASSWORD=$/&$(openssl rand -hex 24)/; s/^DATA_TOWN_MASTER_KEY=$/&$(openssl rand -hex 32)/" .env
```

**3. In `.env` die Domain bei `DATA_TOWN_DOMAIN` eintragen, dann starten**

```bash
docker compose up -d
```

**4. Einrichtungscode anzeigen, die Domain im Browser öffnen und dem Assistenten folgen**

```bash
docker compose logs web | grep Einrichtungscode
```

**Danach `DATA_TOWN_MASTER_KEY` aus `.env` an einem sicheren Ort aufbewahren, getrennt von den Backups.** Ohne ihn sind alle gespeicherten Zugänge verloren.

Wie es weitergeht (Quellen anbinden, KI-Werkzeug verbinden, häufige Fehler), steht in der [ausführlichen Anleitung](deploy/EINRICHTUNG.md).

### Eigener Proxy

Läuft auf dem Server schon Traefik, Nginx Proxy Manager oder ein Cloudflare Tunnel, löschen Sie in `.env` die Zeile `COMPOSE_PROFILES=caddy`. Leiten Sie Ihre Domain dann auf `127.0.0.1:3000`. Der Proxy muss `Host` und `X-Forwarded-Proto: https` mitschicken, ohne HTTPS lehnt Data Town ab. Läuft der Proxy selbst in einem Container oder auf einem anderen Gerät, setzen Sie `WEB_LISTEN` auf eine Adresse, die er erreicht.

**Nur im Heimnetz?** Claude und ChatGPT im Web greifen aus dem Internet zu. Sie erreichen Data Town nur, wenn die Domain öffentlich ist.

## Update

Neue Versionen stehen unter [Releases](https://github.com/christian-klng/data-town/releases), Hinweise dazu im [CHANGELOG](CHANGELOG.md). In `.env` die `DATA_TOWN_VERSION` erhöhen, dann:

```bash
docker compose up -d
```

Vor Änderungen an der Datenbank legt Data Town selbst ein Backup an. Zurück zur alten Version: siehe [Rollback](deploy/EINRICHTUNG.md#rollback).

## Tägliches Backup

Diese Zeile mit `crontab -e` eintragen und die Pfade anpassen. Sie sichert jede Nacht um 3 Uhr und behält sieben Tage:

```
0 3 * * * cd /opt/data-town && docker compose exec -T postgres pg_dump -Fc -U data_town data_town > backup.tmp && mv backup.tmp backup-$(date +\%u).dump
```

Kopieren Sie die Dateien zusätzlich auf ein anderes Gerät. Einspielen: siehe [Tägliches Backup einspielen](deploy/EINRICHTUNG.md#tägliches-backup-einspielen).

## Andere Wege

- **Coolify:** eigene Vorlage [deploy/docker-compose.yml](deploy/docker-compose.yml), Schritte in der [Anleitung](deploy/EINRICHTUNG.md#2-instanz-anlegen).
- **Portainer, Dokploy, Kubernetes …:** Das Image `ghcr.io/christian-klng/data-town:<version>` liest nur Umgebungsvariablen. Eine Instanz besteht aus:
  - `web` (Port 3000) und `worker`: dasselbe Image, Befehl `web` bzw. `worker`, je einmal,
  - PostgreSQL 18,
  - einem Proxy mit HTTPS vor `web`,
  - einem gemeinsamen Volume unter `/backups` für `web` und `worker`,
  - `DATABASE_URL` und `DATA_TOWN_MASTER_KEY` für beide, `PUBLIC_URL` für `web`. [Alle Variablen](ENTWICKLUNG.md#konfiguration)

Getestet werden Docker Compose und Coolify.

## Lizenz

[Sustainable Use License](LICENSE.md): Sie dürfen Data Town im eigenen Unternehmen und privat kostenlos nutzen und anpassen. Weitergeben dürfen Sie es nur kostenlos und nicht-kommerziell. Verkaufen oder als bezahlten Dienst anbieten dürfen Sie es nicht.

Sie möchten Data Town für andere gegen Bezahlung einrichten oder betreuen? Bitte fragen Sie vorher an.

Am Code arbeiten: [ENTWICKLUNG.md](ENTWICKLUNG.md)
