# access-one

Zentrale Steuerung, was KI über MCP aus den Datenquellen eines Unternehmens lesen und schreiben darf, mit lückenlosem Log.

- **Was gebaut wird:** [KONZEPT.md](KONZEPT.md)
- **In welcher Reihenfolge:** [UMSETZUNG.md](UMSETZUNG.md)

Stand: **M0 (Fundament)**. Die App startet, spielt Datenbank-Migrationen ein und meldet ihre Gesundheit. Funktionen folgen ab M1.

## Aufbau

```
src/
  main.ts          Einstieg: startet die Rolle "web" oder "worker"
  config.ts        Konfiguration aus Umgebungsvariablen (geprüft)
  health.ts        Gesundheitsprüfung (Datenbank, Worker, pgvector)
  db/              Datenbankzugang und Migrations-Runner
  web/             Webserver (Oberfläche, API, später MCP-Endpunkt)
  worker/          Hintergrundprozess (später Sync, Prüfungen, Regeln)
migrations/        SQL-Migrationen, nummeriert (0001_name.sql)
test/              Tests (Vitest, gegen eine echte Postgres-Datenbank)
deploy/            Vorlage für Kundeninstanzen auf Coolify
dev/               Lokale Entwicklungs- und Testumgebung
```

Ein Image, zwei Rollen: `docker run IMAGE web` bzw. `docker run IMAGE worker`.

## Lokal entwickeln

Voraussetzungen: Node.js 24, Docker.

```bash
npm install
```

```bash
docker compose -f dev/docker-compose.yml up -d --wait
```

```bash
npm test
```

App lokal starten (zwei Terminals):

```bash
DATABASE_URL=postgres://access_one:access_one_dev@127.0.0.1:54320/access_one npm run dev:web
```

```bash
DATABASE_URL=postgres://access_one:access_one_dev@127.0.0.1:54320/access_one npm run dev:worker
```

Danach: http://localhost:3000/health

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

## Datenbank-Migrationen

- Neue Datei in `migrations/` mit der nächsten Nummer, z.B. `0002_rollen.sql`.
- Die App spielt beim Start alle fehlenden Migrationen ein, jede in einer eigenen Transaktion. Starten Web und Worker gleichzeitig, spielt nur einer ein.
- Übersprungene App-Versionen werden nachgeholt.
- **Eingespielte Migrationen nie ändern.** Die App erkennt das über eine Prüfsumme und startet nicht.
- Ist die Datenbank neuer als die App (Rollback ohne Backup), startet die App nicht. Rollback heißt: vorherige Version starten **und** das Backup von vor dem Update einspielen.

## Release

1. Version in `package.json` erhöhen, z.B. auf `0.2.0`.
2. Tag setzen und pushen:

```bash
git tag v0.2.0
```

```bash
git push origin v0.2.0
```

GitHub Actions prüft, dass Tag und `package.json` übereinstimmen, testet, baut das Image für `amd64` und `arm64` und legt es als `ghcr.io/<konto>/access-one:0.2.0` ab. Ein `latest` gibt es bewusst nicht.

## Kundeninstanz auf Coolify

1. In Coolify eine neue Ressource vom Typ **Docker Compose** anlegen.
   - **Betreute Instanz:** aus diesem Repo, Datei `deploy/docker-compose.yml`.
   - **Selbst betriebene Instanz:** nur den Inhalt von `deploy/docker-compose.yml` einfügen. Der Kunde braucht keinen Zugriff auf das Repo.
2. Umgebungsvariablen setzen:
   - `ACCESS_ONE_IMAGE`, z.B. `ghcr.io/<konto>/access-one`
   - `ACCESS_ONE_VERSION`, z.B. `0.2.0`

   Datenbanknutzer, Passwort und Domain erzeugt Coolify selbst.
3. Ist das Image privat, in Coolify Zugangsdaten für `ghcr.io` hinterlegen. Selbst betreibende Kunden bekommen dafür einen eigenen Token.
4. Deployen. Gesundheit prüfen unter `https://<domain>/health`.

**Update:** `ACCESS_ONE_VERSION` erhöhen und neu deployen.
