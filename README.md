# data-town

Zentrale Steuerung, was KI über MCP aus den Datenquellen eines Unternehmens lesen und schreiben darf, mit lückenlosem Log.

- **Was gebaut wird:** [KONZEPT.md](KONZEPT.md)
- **In welcher Reihenfolge:** [UMSETZUNG.md](UMSETZUNG.md)

Stand: **M1 (Login und Grundgerüst)**. Anmeldung über den IdP des Kunden (OIDC), Rollen, zweiter Faktor für Admins, Einrichtungsassistent und ein manipulationssicheres Log. Datenquellen und MCP folgen ab M2.

## Aufbau

```
src/
  main.ts          Einstieg: startet die Rolle "web" oder "worker"
  config.ts        Konfiguration aus Umgebungsvariablen (geprüft)
  health.ts        Gesundheitsprüfung (Datenbank, Worker, pgvector)
  db/              Datenbankzugang und Migrations-Runner
  crypto/          Tresor (AES-256-GCM) und Zufallswerte
  audit/           Log: nur erweiterbar, mit Prüfkette
  auth/            OIDC-Login, Sitzungen, Nutzer und Rollen
  setup/           Ersteinrichtung (Einrichtungscode)
  web/             Webserver (API, Auslieferung der Oberfläche, später MCP-Endpunkt)
  worker/          Hintergrundprozess (Aufräumen, später Sync, Prüfungen, Regeln)
ui/                Oberfläche (React, Mantine, Vite), wird nach dist/ui gebaut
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

App lokal starten: einmal die Oberfläche bauen, dann Web und Worker in zwei Terminals.

```bash
npm run build
```

```bash
DATABASE_URL=postgres://data_town:data_town_dev@127.0.0.1:54320/data_town DATA_TOWN_MASTER_KEY=dev-master-key-only-for-local-development-0001 ALLOW_INSECURE_IDP=true npm run dev:web
```

```bash
DATABASE_URL=postgres://data_town:data_town_dev@127.0.0.1:54320/data_town DATA_TOWN_MASTER_KEY=dev-master-key-only-for-local-development-0001 npm run dev:worker
```

Danach http://localhost:3000 öffnen. Der Einrichtungscode steht im Log von `dev:web`.

Wer an der Oberfläche arbeitet, startet zusätzlich `npm run dev:ui` und öffnet http://localhost:5173 (Änderungen erscheinen sofort, Schnittstellen gehen an Port 3000).

### Test-Login (Authentik)

```bash
docker compose -f dev/docker-compose.yml --profile idp up -d
```

```bash
node dev/authentik-setup.mjs
```

Das Skript legt in Authentik die Anwendung `data-town` und zwei Testnutzer an und gibt die Werte für den Einrichtungsassistenten aus:

| Nutzer | Passwort | zweiter Faktor |
|---|---|---|
| `anna` | `anna_dev_pw` | statischer Code `11112222` |
| `ben` | `ben_dev_pw` | keiner |

Authentik-Verwaltung: http://localhost:9000, `akadmin` / `authentik_dev_admin`.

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
| `DATA_TOWN_MASTER_KEY` | ja | – | Hauptschlüssel des Tresors, mindestens 32 Zeichen. **Nie ändern, gesondert sichern.** |
| `PUBLIC_URL` | nein | aus der Anfrage | öffentliche Adresse, z.B. `https://data-town.firma.de` |
| `SESSION_HOURS` | nein | `12` | maximale Dauer einer Anmeldung (nach 2 Stunden ohne Aktivität endet sie früher) |
| `ALLOW_INSECURE_IDP` | nein | `false` | IdP ohne HTTPS erlauben, **nur für lokale Tests** |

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

GitHub Actions prüft, dass Tag und `package.json` übereinstimmen, testet, baut das Image für `amd64` und `arm64` und legt es als `ghcr.io/<konto>/data-town:0.2.0` ab. Ein `latest` gibt es bewusst nicht.

## Kundeninstanz auf Coolify

1. In Coolify eine neue Ressource vom Typ **Docker Compose** anlegen.
   - **Betreute Instanz:** aus diesem Repo, Datei `deploy/docker-compose.yml`.
   - **Selbst betriebene Instanz:** nur den Inhalt von `deploy/docker-compose.yml` einfügen. Der Kunde braucht keinen Zugriff auf das Repo.
2. Umgebungsvariablen setzen:
   - `DATA_TOWN_IMAGE`, z.B. `ghcr.io/<konto>/data-town`
   - `DATA_TOWN_VERSION`, z.B. `0.2.0`

   Datenbanknutzer, Passwort, Hauptschlüssel und Domain erzeugt Coolify selbst.
3. Deployen. Das Image ist öffentlich, Zugangsdaten für die Registry sind nicht nötig.
   Gesundheit prüfen unter `https://<domain>/health`.
4. **Hauptschlüssel sichern:** In Coolify unter Environment Variables den Wert von `SERVICE_PASSWORD_64_MASTERKEY` kopieren und getrennt von den Datenbank-Backups aufbewahren. Ohne ihn sind die gespeicherten Geheimnisse (z.B. das Client-Secret des IdP) nach einer Wiederherstellung verloren.
5. **Einrichten:** Im Log des Dienstes `web` steht `Einrichtungscode: XXXX-XXXX-XXXX`. Die Adresse der Instanz öffnen und dem Assistenten folgen:
   1. Code eingeben,
   2. beim IdP des Kunden eine OIDC-Anwendung mit der angezeigten Redirect-URI anlegen und Issuer, Client-ID und Secret eintragen,
   3. als erster Admin anmelden (mit zweitem Faktor).

   Der Code gilt, bis die Einrichtung abgeschlossen ist. Nach 10 Fehlversuchen ist die Eingabe 15 Minuten gesperrt.

**Update:** `DATA_TOWN_VERSION` erhöhen und neu deployen.
