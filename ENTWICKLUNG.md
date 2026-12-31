# Entwicklung

Für alle, die am Code arbeiten. Installieren und betreiben: [README.md](README.md).

## Aufbau

```
src/
  main.ts          Einstieg: startet die Rolle "web", "worker" oder "operator"
  config.ts        Konfiguration aus Umgebungsvariablen (geprüft)
  health.ts        Gesundheitsprüfung (Datenbank, Worker)
  db/              Datenbankzugang und Migrations-Runner
  crypto/          Tresor (AES-256-GCM) und Zufallswerte
  audit/           Log: nur erweiterbar, mit Prüfkette
  auth/            Konten, Passwörter, zweiter Faktor (TOTP), Nutzer und Rollen
  setup/           Ersteinrichtung (Einrichtungscode)
  access/          Zugangs-Modul: Zugangsdaten der Quellen im Tresor, Token-Erneuerung
  connectors/      Connector-Schnittstelle und eingebaute Connectors (github/)
  sources/         Datenquellen, Objekte, Einstufung, Synchronisierung und Gesundheitsprüfung
  mcp/             MCPs, effektive Rechte, MCP-Server mit Filter und Log
  oauth/           Eigener OAuth-Server für KI-Clients
  web/             Webserver (API, OAuth, MCP-Endpunkt /mcp/<id>, Auslieferung der Oberfläche)
  worker/          Hintergrundprozess (Aufräumen, stündliche Synchronisierung)
  ops/             Betrieb: Backup vor Migrationen, Wiederherstellung, „Update verfügbar“
  operator/        Betreiber-Sicht: Gesundheit und Version aller Instanzen
ui/                Oberfläche „Data Town“ (React, Mantine, Vite), wird nach dist/ui gebaut
  city/            Stadtplan: Geometrie, Gebäude, Popups
migrations/        SQL-Migrationen, nummeriert (0001_name.sql)
test/              Tests (Vitest, gegen eine echte Postgres-Datenbank)
deploy/            Vorlage für Coolify, Vorlage für Docker Compose (docker/), Anleitung, Betreiber-Sicht (operator/)
dev/               Lokale Entwicklungs- und Testumgebung
```

Ein Image, drei Rollen: `docker run IMAGE web`, `docker run IMAGE worker` und die Betreiber-Sicht `docker run IMAGE operator`.

## Lokal entwickeln

Voraussetzungen: Node.js 24, Docker.

```bash
npm install
```

```bash
docker compose -f dev/docker-compose.yml --profile databases up -d --wait
```

```bash
npm test
```

Das Profil `databases` startet zusätzlich MySQL, MariaDB, ClickHouse und MongoDB. Fehlt eine davon, überspringt `npm test` ihre Tests.

Die Tests für Backup und Rollback brauchen `pg_dump` und `pg_restore` der Version 18. Sind sie nicht installiert, rufen die Tests sie über `docker exec` im Postgres-Container aus `dev/docker-compose.yml` auf. Mit `PG_BIN_DIR` lässt sich ein eigenes Verzeichnis angeben.

App lokal starten: einmal die Oberfläche bauen, dann Web und Worker in zwei Terminals.

```bash
npm run build
```

```bash
DATABASE_URL=postgres://data_town:data_town_dev@127.0.0.1:54320/data_town DATA_TOWN_MASTER_KEY=dev-master-key-only-for-local-development-0001 npm run dev:web
```

```bash
DATABASE_URL=postgres://data_town:data_town_dev@127.0.0.1:54320/data_town DATA_TOWN_MASTER_KEY=dev-master-key-only-for-local-development-0001 npm run dev:worker
```

Danach http://localhost:3000 öffnen. Der Einrichtungscode steht im Log von `dev:web`.

Wer an der Oberfläche arbeitet, startet zusätzlich `npm run dev:ui` und öffnet http://localhost:5173 (Änderungen erscheinen sofort, Schnittstellen gehen an Port 3000).

### Test-Datenquellen

```bash
docker compose -f dev/docker-compose.yml --profile testenv up -d --wait
```

| Dienst | Adresse | Testzugang |
|---|---|---|
| Nextcloud | http://localhost:8081 | `admin` / `nextcloud_dev_admin` |
| Dovecot (IMAP, nur STARTTLS) | `127.0.0.1:1143` | beliebiger Nutzer / `dovecot_dev_pw` |
| GitHub | eigene Test-Organisation | muss manuell angelegt werden |

Alle Zugangsdaten in `dev/` sind reine Testwerte für die lokale Umgebung.

## Konfiguration

| Variable | Pflicht | Standard | Bedeutung |
|---|---|---|---|
| `DATABASE_URL` | ja | – | Postgres-Verbindung |
| `PORT` | nein | `3000` | Port des Webservers |
| `HOST` | nein | `0.0.0.0` | Adresse des Webservers |
| `APP_VERSION` | nein | `dev` | wird beim Image-Build gesetzt |
| `LOG_LEVEL` | nein | `info` | `fatal` … `trace`, `silent` |
| `WORKER_HEARTBEAT_SECONDS` | nein | `30` | Takt des Worker-Lebenszeichens |
| `DATA_TOWN_MASTER_KEY` | ja | – | Hauptschlüssel des Tresors, mindestens 32 Zeichen. **Gesondert sichern, nur zusammen mit `DATA_TOWN_MASTER_KEY_OLD` ändern.** |
| `DATA_TOWN_MASTER_KEY_OLD` | nein | – | nur beim Wechsel des Hauptschlüssels: der bisherige Wert. Beim Start wird alles auf den neuen umgeschlüsselt, danach entfernen. |
| `PUBLIC_URL` | nein | aus der Anfrage | öffentliche Adresse, z.B. `https://data-town.firma.de`. `http://` startet nur mit localhost. |
| `SESSION_HOURS` | nein | `12` | maximale Dauer einer Anmeldung (nach 2 Stunden ohne Aktivität endet sie früher) |
| `BACKUP_DIR` | nein | im Image `/backups`, sonst keins | Verzeichnis für Backups vor Migrationen. Ohne Angabe (nur bei der Entwicklung) wird ohne Backup migriert. |
| `PG_BIN_DIR` | nein | aus `PATH` | Verzeichnis mit `pg_dump` und `pg_restore` |
| `DATA_TOWN_RESTORE` | nein | – | Name einer Backup-Datei aus `BACKUP_DIR`, die beim Start eingespielt wird (Rollback) |
| `UPDATE_CHECK` | nein | `true` | tägliche Abfrage „Update verfügbar“ bei GitHub |
| `DATA_TOWN_MANAGED` | nein | `false` | `true` bei Instanzen, die ein Betreiber für einen Kunden betreibt: Data Town verbindet sich dann nur mit öffentlich erreichbaren Servern (`src/safety/outbound.ts`), und die App verweist für Updates und Betrieb auf den Betreiber. |

Die Betreiber-Sicht (`operator`) braucht nur `OPERATOR_INSTANCES` (Name=Adresse, durch Kommas getrennt) und `OPERATOR_PASSWORD` (mindestens 16 Zeichen), dazu freiwillig `PORT`, `LOG_LEVEL` und `UPDATE_CHECK`.

## Datenbank-Migrationen

- Neue Datei in `migrations/` mit der nächsten Nummer, z.B. `0002_rollen.sql`.
- Die App spielt beim Start alle fehlenden Migrationen ein, jede in einer eigenen Transaktion. Starten Web und Worker gleichzeitig, spielt nur einer ein.
- Übersprungene App-Versionen werden nachgeholt.
- **Eingespielte Migrationen nie ändern.** Die App erkennt das über eine Prüfsumme und startet nicht.
- Stehen Migrationen aus, legt die App vorher mit `pg_dump` ein Backup in `BACKUP_DIR` an. Scheitert es, wird nichts eingespielt. Die letzten 5 Backups bleiben.
- Ist die Datenbank neuer als die App (Rollback ohne Backup), startet die App nicht und nennt die vorhandenen Backups. Rollback heißt: vorherige Version starten **und** mit `DATA_TOWN_RESTORE` das Backup von vor dem Update einspielen (siehe [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8).

## Release

1. Version in `package.json` und `deploy/docker/.env.example` erhöhen, z.B. auf `0.2.0` (die CI prüft, dass beide gleich sind), und einen Abschnitt in [CHANGELOG.md](CHANGELOG.md) schreiben.
2. Tag setzen und pushen:

```bash
git tag -a v0.2.0 -m "Kurze Release-Notes: was neu ist, worauf beim Update zu achten ist"
```

```bash
git push origin v0.2.0
```

GitHub Actions prüft, dass Tag und `package.json` übereinstimmen, testet, baut das Image für `amd64` und `arm64` und legt es als `ghcr.io/<konto>/data-town:0.2.0` ab. Ein `latest` gibt es bewusst nicht. Danach legt der Workflow ein GitHub-Release an, mit dem Text des annotierten Tags als Release-Notes (bei einem einfachen Tag automatisch erzeugt). Aus diesem Release erfahren die Instanzen „Update verfügbar“.
