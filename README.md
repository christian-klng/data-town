# data-town

Zentrale Steuerung, was KI über MCP aus den Datenquellen eines Unternehmens lesen und schreiben darf, mit lückenlosem Log.

- **Eine Instanz einrichten und betreiben:** [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md)

Stand: **M1 (Login und Grundgerüst)**. Eigene Konten mit Einladungslink, Passwort und zweitem Faktor (Authenticator-App, für Admins Pflicht), Rollen, Einrichtungsassistent und ein manipulationssicheres Log. Ein externer Login-Dienst ist nicht nötig. Datenquellen und MCP folgen ab M2.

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
deploy/            Vorlage für Kundeninstanzen auf Coolify, Anleitung, Vorlage der Betreiber-Sicht (operator/)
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
| `DATA_TOWN_MANAGED` | nein | `false` | betreute Instanz: Der Hinweis sagt „Der Betreiber spielt Updates ein“ |

Die Betreiber-Sicht (`operator`) braucht nur `OPERATOR_INSTANCES` (Name=Adresse, durch Kommas getrennt) und `OPERATOR_PASSWORD` (mindestens 16 Zeichen), dazu freiwillig `PORT`, `LOG_LEVEL` und `UPDATE_CHECK`.

## Datenbank-Migrationen

- Neue Datei in `migrations/` mit der nächsten Nummer, z.B. `0002_rollen.sql`.
- Die App spielt beim Start alle fehlenden Migrationen ein, jede in einer eigenen Transaktion. Starten Web und Worker gleichzeitig, spielt nur einer ein.
- Übersprungene App-Versionen werden nachgeholt.
- **Eingespielte Migrationen nie ändern.** Die App erkennt das über eine Prüfsumme und startet nicht.
- Stehen Migrationen aus, legt die App vorher mit `pg_dump` ein Backup in `BACKUP_DIR` an. Scheitert es, wird nichts eingespielt. Die letzten 5 Backups bleiben.
- Ist die Datenbank neuer als die App (Rollback ohne Backup), startet die App nicht und nennt die vorhandenen Backups. Rollback heißt: vorherige Version starten **und** mit `DATA_TOWN_RESTORE` das Backup von vor dem Update einspielen (siehe [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8).

## Release

1. Version in `package.json` erhöhen, z.B. auf `0.2.0`.
2. Tag setzen und pushen:

```bash
git tag -a v0.2.0 -m "Kurze Release-Notes: was neu ist, worauf beim Update zu achten ist"
```

```bash
git push origin v0.2.0
```

GitHub Actions prüft, dass Tag und `package.json` übereinstimmen, testet, baut das Image für `amd64` und `arm64` und legt es als `ghcr.io/<konto>/data-town:0.2.0` ab. Ein `latest` gibt es bewusst nicht. Danach legt der Workflow ein GitHub-Release an, mit dem Text des annotierten Tags als Release-Notes (bei einem einfachen Tag automatisch erzeugt). Aus diesem Release erfahren die Instanzen „Update verfügbar“.

## Kundeninstanz auf Coolify

Die vollständige Anleitung für Kunden, mit Vorbereitungsliste, Backups, Rollback und häufigen Fehlern, steht in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md). Kurzfassung:

1. In Coolify eine neue Ressource vom Typ **Docker Compose** anlegen.
   - **Betreute Instanz:** aus diesem Repo, Datei `deploy/docker-compose.yml`.
   - **Selbst betriebene Instanz:** nur den Inhalt von `deploy/docker-compose.yml` einfügen. Der Kunde braucht keinen Zugriff auf das Repo.
2. Umgebungsvariablen setzen:
   - `DATA_TOWN_IMAGE`, z.B. `ghcr.io/<konto>/data-town`
   - `DATA_TOWN_VERSION`, z.B. `0.3.0`

   Datenbanknutzer, Passwort, Hauptschlüssel und Domain erzeugt Coolify selbst.
3. Deployen. Das Image ist öffentlich, Zugangsdaten für die Registry sind nicht nötig.
   Gesundheit prüfen unter `https://<domain>/health`.
   **Nur mit HTTPS:** In Coolify eine Domain mit `https://` eintragen. Anfragen ohne HTTPS lehnt die App ab (403), außer auf localhost.
4. **Hauptschlüssel sichern:** In Coolify unter Environment Variables den Wert von `SERVICE_PASSWORD_64_MASTERKEY` kopieren und getrennt von den Datenbank-Backups aufbewahren. Ohne ihn sind die gespeicherten Geheimnisse (z.B. die Schlüssel des zweiten Faktors) nach einer Wiederherstellung verloren.
5. **Einrichten:** Im Log des Dienstes `web` steht `Einrichtungscode: XXXX-XXXX-XXXX`. Die Adresse der Instanz öffnen und dem Assistenten folgen:
   1. Code eingeben,
   2. ersten Admin anlegen (Name, E-Mail-Adresse, Passwort),
   3. zweiten Faktor mit einer Authenticator-App einrichten und die Wiederherstellungscodes sichern,
   4. freiwillig den E-Mail-Versand über den Mailserver der Firma eintragen (geht auch später unter „Regeln“).

   Weitere Nutzer legt der Admin unter „Nutzer“ an und gibt ihnen den Einladungslink weiter, mit eingerichtetem E-Mail-Versand auch per E-Mail.

   Der Code gilt, bis die Einrichtung abgeschlossen ist. Nach 10 Fehlversuchen ist die Eingabe 15 Minuten gesperrt.

**Update:** `DATA_TOWN_VERSION` erhöhen und neu deployen.

**Update von 0.8.9 auf 0.8.10:** Enthält Sicherheitskorrekturen, **bitte zeitnah aktualisieren.** Data Town prüft die Rückadressen beim Verbinden von KI-Werkzeugen strenger und verarbeitet HTML-Mails ohne Verzögerung bei präparierten Inhalten. Wird bei Mail ein Postfach statt eines Ordners angegeben, gelten die Rechte seines Posteingangs. Ordner in der Nextcloud lassen sich nur noch verschieben oder löschen, wenn das Recht auch für alle bekannten Unterordner gilt. Das Wiedereinschalten eines MCP gibt eine andere Person frei als die, die es angefragt hat, und zusätzliche Quellen mit ⚡ warten auf eine zweite Person. Wer beim E-Mail-Versand Server, Port, Verschlüsselung oder Benutzer ändert, gibt das Passwort neu ein. Die Migration 0022 läuft beim Start; `/health` meldet danach Schema-Version 22. Vorher legt die App das Backup `…_vor-0.8.10_schema-21.dump` an. In Coolify `DATA_TOWN_VERSION=0.8.10` setzen und neu ausrollen. Für ein Rollback `DATA_TOWN_VERSION=0.8.9` und `DATA_TOWN_RESTORE` auf den Namen dieses Backups setzen (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8). Ein Rollback bringt die korrigierten Lücken zurück.

**Update von 0.8.8 auf 0.8.9:** Enthält Sicherheitskorrekturen, **bitte zeitnah aktualisieren.** Data Town prüft Pfade und Branches bei GitHub und Nextcloud strenger, Sperren gelten in jeder Ordnertiefe. Nextcloud-Pfade müssen jetzt genau so geschrieben sein, wie die Ordnerliste sie zeigt, auch bei Groß- und Kleinschreibung. Neu ist die Seite „Sicherheit“ mit automatischen Prüfungen, Quiz und Zugriffsprüfung, dazu eine zuständige Person pro Quelle. Der Zugriff lässt sich pro Person und Quelle auf „Wie global“, „Angepasst“ oder „Kein Zugriff“ stellen: Bestehende Personen behalten genau ihre bisherigen Rechte, für neue Personen und neue Quellen gilt „Wie global“. Deshalb **bei neuen Quellen vor dem Einstufen die globalen Rechte prüfen.** Die Migrationen 0019 bis 0021 laufen beim Start; `/health` meldet danach Schema-Version 21. Vorher legt die App das Backup `…_vor-0.8.9_schema-18.dump` an. In Coolify `DATA_TOWN_VERSION=0.8.9` setzen und neu ausrollen. Für ein Rollback `DATA_TOWN_VERSION=0.8.8` und `DATA_TOWN_RESTORE` auf den Namen dieses Backups setzen (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8). Ein Rollback bringt die korrigierten Lücken zurück.

**Update von 0.8.7 auf 0.8.8:** Neue Quelle „Datenbank“ für PostgreSQL, MySQL, MariaDB, ClickHouse, MongoDB und Supabase, nur lesend. Verschlüsselung oder Passwort ist Pflicht. Tabellen und Ansichten starten als ⬜, freies SQL gibt es nicht. **Vor dem Anbinden** einen Datenbanknutzer anlegen, der nur die nötigen Tabellen lesen darf (Befehle in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 6), mit Schreibrechten wird die Quelle rot. Supabase ist bisher nicht an einem echten Projekt getestet. Die Migration 0018 erlaubt die neue Quellenart; `/health` meldet danach Schema-Version 18. Vorher legt die App das Backup `…_vor-0.8.8_schema-17.dump` an. In Coolify `DATA_TOWN_VERSION=0.8.8` setzen und neu ausrollen. Für ein Rollback `DATA_TOWN_VERSION=0.8.7` und `DATA_TOWN_RESTORE` auf den Namen dieses Backups setzen (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8).

**Update von 0.8.6 auf 0.8.7:** Neue Quelle „Exchange“ für einen eigenen Exchange-Server ab 2013 SP1, nicht für Microsoft 365. Data Town liest Mails und Kalender über EWS mit einem Dienstkonto, IMAP braucht es nicht, und geschrieben wird nichts. Postfächer ordnet Data Town über die E-Mail-Adresse zu, gemeinsame legt der Admin an. Postfächer, Ordner und Kalender starten als ⬜, Kalender erben nichts vom Postfach. Private Termine sieht die KI nie, vertrauliche nur als „Belegt“. **Vor dem Anbinden** begrenzt der Exchange-Admin das Dienstkonto auf die gewünschten Postfächer, sonst erreicht es alle (Befehle in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 6). Getestet ist die Quelle bisher gegen einen nachgebauten Server, noch nicht an einem echten Exchange. Die Migration 0017 erlaubt die neue Quellenart; `/health` meldet danach Schema-Version 17. Vorher legt die App das Backup `…_vor-0.8.7_schema-16.dump` an. In Coolify `DATA_TOWN_VERSION=0.8.7` setzen und neu ausrollen. Für ein Rollback `DATA_TOWN_VERSION=0.8.6` und `DATA_TOWN_RESTORE` auf den Namen dieses Backups setzen (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8).

**Update von 0.8.5 auf 0.8.6:** Nextcloud-Kalender und „Anbindung prüfen“. Kalender, die das Nextcloud-Konto sieht, erscheinen nach der nächsten Synchronisierung als eigene Objekte neben den Ordnern, zunächst ⬜ und damit für die KI gesperrt. Nach dem Einstufen und mit einem Recht kann die KI Termine anzeigen und lesen (👁), anlegen (✏️) und mit zweiter Person ändern und löschen (⚡). Private Termine sieht sie nie, vertrauliche nur als „Belegt“; Serientermine und Termine mit Teilnehmern bleiben nur lesbar, Einladungen verschickt Data Town nicht. Fehlt eine Quelle, prüft die Kachel „Andere Quelle“ unter „Quelle anbinden“ den Server ohne Zugangsdaten aus dem Netz der Instanz: Erreichbarkeit, Zertifikat, Anmeldearten und bekannte Schnittstellen. Den Bericht gibt der Admin selbst weiter, Data Town sendet nichts (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 6). Keine Migration, `/health` meldet weiter Schema-Version 16. In Coolify `DATA_TOWN_VERSION=0.8.6` setzen und neu ausrollen. Für ein Rollback `DATA_TOWN_VERSION=0.8.5` setzen. **Vor dem Rollback** freigegebene Kalender unter „Einstufung“ auf 🔴 setzen: 0.8.5 unterscheidet Ordner und Kalender nicht, ein freigegebener Kalender könnte sonst bis zur nächsten Synchronisierung einen gleichnamigen gesperrten Ordner für die KI öffnen.

**Update von 0.8.4 auf 0.8.5:** Postfächer sind Objekte wie alle anderen. Auch das Postfach einer Person startet als ⬜ und steht mit seinen Ordnern auf der Seite „Einstufung“ und im Quellen-Popup, mit dem Namen der Person. Nach dem Einstufen kann ein Admin es beliebigen Personen freigeben, auch Kollegen. Klären Sie vorher, was bei Ihnen zulässig ist (Datenschutz, Betriebsrat), vor allem mit Master-User, denn dort hinterlegt niemand selbst ein Passwort. **Nach dem Update nötig:** Postfächer, die bisher nur automatisch 🟡 waren, stehen wieder auf ⬜, und die KI erreicht sie erst nach dem Einstufen wieder. Vergebene Rechte bleiben gespeichert und gelten danach weiter; selbst eingestufte Postfächer und Ordner behalten ihre Stufe. Bei Miro erscheinen Bereiche als Ordner über den Boards und lassen sich benennen. Im Stadtplan ist „Quelle anbinden“ ein fester Knopf unten rechts, und Erklärungen stehen in Tooltips. Die Migration 0016 setzt die Stufen zurück; `/health` meldet danach Schema-Version 16. Vorher legt die App das Backup `…_vor-0.8.5_schema-15.dump` an. In Coolify `DATA_TOWN_VERSION=0.8.5` setzen und neu ausrollen. Für ein Rollback `DATA_TOWN_VERSION=0.8.4` und `DATA_TOWN_RESTORE` auf den Namen dieses Backups setzen (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8).

**Update von 0.8.3 auf 0.8.4:** Einstufung schlägt Rechte. Bei nicht eingestuften und gesperrten Objekten sind die Schalter 👁 ✏️ ⚡ im Stadtplan ausgegraut, bei Bereichen, Personen und im Editor des MCP; der Server lehnt Freigaben dort ab, Einschränken geht weiter. Früher vergebene Rechte bleiben gespeichert und wirken wieder, sobald das Objekt freigegeben ist. Ist in einer Quelle noch nichts eingestuft, bietet ihr Popup statt der Bereiche die vier Stufen für die ganze Quelle an und führt mit „Quelle einstufen“ zur Seite „Einstufung“. Für die KI ändert sich nichts, sie sah solche Objekte schon bisher nicht. Keine Migration, `/health` meldet weiter Schema-Version 15. In Coolify `DATA_TOWN_VERSION=0.8.4` setzen und neu ausrollen. Für ein Rollback genügt es, `DATA_TOWN_VERSION=0.8.3` zu setzen.

**Update von 0.8.2 auf 0.8.3:** Schreiben bei Notion, Miro und Teams. Die KI legt bei Notion Unterseiten und Datenbank-Einträge an und hängt Text an (✏️), legt bei Miro Haftnotizen, Text und Rahmen an (✏️) und sendet bei Teams Nachrichten und Antworten in Kanäle (⚡, mit zweiter Person). Alles trägt einen Hinweis, für wen es erstellt wurde; Vorhandenes ändert oder löscht sie nicht. „Board lesen“ bei Miro gruppiert nach Rahmen und nennt Position und Größe. Die Seite „Einstufung“ zeigt eine Weltkugel an Objekten, die in der Quelle öffentlich sind (GitHub, Nextcloud, Notion, Miro). Bestehende Quellen bleiben bei ihrer Einstellung. Zum Schreiben braucht die eigene App beim Anbieter ein weiteres Recht und die Quelle danach „Neu verbinden“ (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 6). Keine Migration, `/health` meldet weiter Schema-Version 15. In Coolify `DATA_TOWN_VERSION=0.8.3` setzen und neu ausrollen. Für ein Rollback genügt es, `DATA_TOWN_VERSION=0.8.2` zu setzen.

**Update von 0.8.1 auf 0.8.2:** Einstufung neu gestaltet, Hauptschlüssel wechselbar, nur noch HTTPS. Die Seite „Einstufung“ gruppiert die Objekte nach Quelle, aufklappbar, mit den Stufen als Badges. Ein Klick an der Quelle stuft alle dort noch offenen Objekte ein; solche mit strengerem Vorschlag bleiben offen, neue Objekte kommen weiter als ⬜. Die letzte Änderung lässt sich kurz danach rückgängig machen, und jede Quelle zeigt ihre letzte Synchronisierung und lässt sich dort synchronisieren. Der Hauptschlüssel lässt sich mit `DATA_TOWN_MASTER_KEY_OLD` wechseln (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8). Prüfer sehen die Ordnernamen in persönlichen Postfächern. **Vor dem Update prüfen:** Anfragen ohne HTTPS lehnt die App jetzt mit 403 ab, und mit einer `PUBLIC_URL`, die mit `http://` beginnt, startet sie nicht mehr, beides außer auf localhost. Keine Migration, `/health` meldet weiter Schema-Version 15. In Coolify `DATA_TOWN_VERSION=0.8.2` setzen und neu ausrollen. Für ein Rollback genügt es, `DATA_TOWN_VERSION=0.8.1` zu setzen.

**Update von 0.8.0 auf 0.8.1:** Weniger speichern und MCPs auf Netze beschränken. Das Protokoll nennt nur noch Kennungen (z.B. Datei-ID, Mail-UID), keine Suchbegriffe, Pfade und Dateinamen; ältere Einträge bleiben bis zur Löschfrist unverändert. Kurzlebige Datei-Adressen werden beim Einlösen gelöscht, aus der Quelle verschwundene Objekte nach der Löschfrist, Repo-Beschreibungen nicht mehr gespeichert. Pro MCP lässt sich unter „Zugriff ändern“ eintragen, aus welchen Netzen er erreichbar ist, leer heißt wie bisher von überall. Data Town vertraut `X-Forwarded-*` dafür nur noch vom direkt vorgeschalteten Proxy: Steht davor noch ein Proxy oder CDN, sieht es dessen Adresse, und ohne gesetzte `PUBLIC_URL` kommen Protokoll und Host vom letzten Proxy. `/health` nennt `pgvector` nicht mehr. Die Migration 0015 ergänzt eine Spalte für die Netze; `/health` meldet danach Schema-Version 15. Vorher legt die App das Backup `…_vor-0.8.1_schema-14.dump` an. In Coolify `DATA_TOWN_VERSION=0.8.1` setzen und neu ausrollen. Ein Rollback auf 0.8.0 geht nur über den Notweg in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8.

**Update von 0.7.6 auf 0.8.0:** Neue Quellen Notion, Miro und Microsoft Teams: „Quelle anbinden“ öffnet ein Fenster mit allen Quellen als Raster mit Suche. Notion, Miro und Teams melden sich per OAuth mit einer eigenen App beim Anbieter an (Anleitung in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 6), sind zunächst nur lesend und bringen ihre Seiten und Datenbanken, Boards bzw. Teams und Kanäle als Objekte mit. Data Town erneuert die Anmeldung selbst; lehnt der Anbieter sie ab, wird die Quelle 🔴 und das Quellen-Popup bietet „Neu verbinden“. Gmail ist als Kachel dabei und nutzt die Mail-Quelle mit App-Passwort. Für die Rückleitungs-Adresse muss `PUBLIC_URL` gesetzt sein. Die Migration 0014 erweitert die Quellentypen und legt eine Tabelle für laufende Anmeldungen an; `/health` meldet danach Schema-Version 14. Vorher legt die App das Backup `…_vor-0.8.0_schema-13.dump` an. In Coolify `DATA_TOWN_VERSION=0.8.0` setzen und neu ausrollen. Ein Rollback auf 0.7.6 geht nur über den Notweg in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8.

**Update von 0.7.5 auf 0.7.6:** Dateien über kurzlebige Adressen: Die KI holt sich über den MCP eine Adresse, lädt damit eine Nextcloud-Datei unverändert herunter (👁 „Datei herunterladen“, 5 Minuten, einmal) und lädt eine neue Datei oder eine neue Fassung wieder hoch („Datei anlegen“ bzw. „Datei bearbeiten“, 15 Minuten, einmal, ersetzen nur mit Versionskennung). Das geht für alle Dateien, auch Office und PDF, bis 50 MB. Beim Einlösen prüft Data Town die Rechte erneut, das Protokoll nennt Pfad, Größe und Prüfsumme. Die Sandbox der KI muss die Instanz unter `PUBLIC_URL` erreichen. MCPs mit „Nur lesen“ dürfen jetzt auch herunterladen, bei „Benutzerdefiniert“ muss die Aktion angehakt werden. Im Quellen-Popup ist „Global“ jetzt eine Reihe Schalter. Die Migration 0013 legt eine Tabelle für die Adressen an; `/health` meldet danach Schema-Version 13. Vorher legt die App das Backup `…_vor-0.7.6_schema-12.dump` an. In Coolify `DATA_TOWN_VERSION=0.7.6` setzen und neu ausrollen. Ein Rollback auf 0.7.5 geht nur über den Notweg in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8.

**Update von 0.7.4 auf 0.7.5:** Nextcloud bearbeiten: Die KI kann Textdateien ändern (eine Textstelle oder die ganze Datei, nur mit der Version aus „Datei lesen“), Dateien und Ordner umbenennen und Ordner anlegen (✏️) sowie Dateien und Ordner verschieben und in den Papierkorb löschen (⚡, mit zweiter Person). Verschoben wird nur in gleich oder strenger eingestufte Ordner, geteilte Ordner anderer nie. Neue Prüfungen „Versionen“ und „Papierkorb“: Sind sie in der Nextcloud aus, ist Bearbeiten bzw. Löschen nicht möglich. Keine Migration, `/health` meldet weiter Schema-Version 12. In Coolify `DATA_TOWN_VERSION=0.7.5` setzen und neu ausrollen, danach bei Nextcloud-Quellen „Jetzt synchronisieren“, damit die neuen Prüfungen erscheinen. Ein Rollback auf 0.7.4 geht ohne Wiederherstellung; die neuen Werkzeuge fehlen dann wieder.

**Update von 0.7.3 auf 0.7.4:** Rechte pro Bereich: Im Quellen-Popup legt der Admin pro Ordner oder Repo fest, ob dort 👁, ✏️ oder ⚡ möglich ist, und kann einzelne Aktionen abschalten. Personen bekommen nie mehr als der Bereich, ein MCP lässt sich zusätzlich auf Bereiche eingrenzen. Nextcloud schreibt neue Dateien in jeden Ordner mit ✏️ statt in die KI-Ablage; eine bestehende KI-Ablage wird ein normaler Ordner mit ihren Rechten. Stadtplan und Popups zeigen keine Einstufung mehr, eingestuft wird auf der Seite „Einstufung“. Die Migration 0012 legt die Grenzen der Bereiche an (anfangs wie die Quelle, es ändert sich also nichts) und stellt die Häkchen bei „Benutzerdefiniert“ auf „pro Quelle“ um; `/health` meldet danach Schema-Version 12. Vorher legt die App das Backup `…_vor-0.7.4_schema-11.dump` an. In Coolify `DATA_TOWN_VERSION=0.7.4` setzen und neu ausrollen. Ein Rollback auf 0.7.3 geht nur über den Notweg in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8.

**Update von 0.7.2 auf 0.7.3:** Nextcloud übernimmt jetzt alle Ordner des angebundenen Kontos, eigene und geteilte, zunächst als ⬜ gesperrt. Was die KI lesen darf, regelt die Einstufung in Data Town. Die Anmeldung geht auch per E-Mail. Die Prüfung auf Schreibrechte bei „Nur lesen“ entfällt für Nextcloud, ein Admin-Konto bleibt rot. Keine Migration, `/health` meldet weiter Schema-Version 11. In Coolify `DATA_TOWN_VERSION=0.7.3` setzen und neu ausrollen, danach bei Nextcloud-Quellen „Jetzt synchronisieren“. Ein Rollback auf 0.7.2 geht ohne Wiederherstellung; die eigenen Ordner gelten dann bei der nächsten Synchronisierung als verschwunden.

**Update von 0.7.1 auf 0.7.2:** Unterstützt die MCP-Spezifikation 2026-07-28 neben 2025-11-25 am selben Endpunkt (SDK v2). KI-Werkzeuge wie ChatGPT und Claude können sich per Client-Dokument (CIMD) anmelden; die Zustimmung zeigt dann die geprüfte Domain. Die Migration 0011 erweitert die Tabelle der KI-Clients, `/health` meldet danach Schema-Version 11. Vorher legt die App das Backup `…_vor-0.7.2_schema-10.dump` an. In Coolify `DATA_TOWN_VERSION=0.7.2` setzen und neu ausrollen. Ein Rollback auf 0.7.1 geht nur über den Notweg in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8. Der Server braucht für CIMD ausgehend HTTPS zu den Adressen der KI-Werkzeuge.

**Update von 0.7.0 auf 0.7.1:** Nur die Oberfläche ändert sich (Logo und Akzentfarbe von ai up, Not-Aus im Konto-Menü), keine Migration, `/health` meldet weiter Schema-Version 10. In Coolify `DATA_TOWN_VERSION=0.7.1` setzen und neu ausrollen; ein Rollback auf 0.7.0 geht ohne Wiederherstellung.

**Update von 0.6.0 auf 0.7.0:** Ab jetzt legt die App vor jeder Datenbankänderung ein Backup im neuen Volume `data-town-backups` an (die Migrationen 0009 für Löschfrist und Monatsabschnitte des Protokolls und 0010 für den Betrieb, `/health` meldet danach Schema-Version 10). Damit das Volume entsteht, die Vorlage `deploy/docker-compose.yml` in Coolify durch die neue ersetzen und erst dann ausrollen. Schon dieses Update erzeugt das erste Backup (`…_vor-0.7.0_schema-8.dump`). Ein Rollback auf 0.6.0 geht nur über den Notweg in [deploy/EINRICHTUNG.md](deploy/EINRICHTUNG.md), Abschnitt 8.

**Update von 0.5.0 auf 0.6.0:** Die Migrationen 0007 und 0008 legen Mail- und Nextcloud-Quellen, Kontozuordnung, Alarmregeln, Benachrichtigungen und Aufgaben an, `/health` meldet danach Schema-Version 8. Die vier Alarmregeln sind ab dem Update an; „Mehrere fehlgeschlagene Logins“ sperrt die MCPs der Person automatisch (5 Fehlversuche in 15 Minuten). Damit Alarme ankommen, unter „Regeln“ → „Benachrichtigungen“ den Mailserver der Firma eintragen und eine Test-Mail schicken; der Server muss dafür den SMTP-Server erreichen (meist Port 587 oder 465). Ohne E-Mail-Versand zeigt die Seite einen gelben Hinweis. SMS über seven.io ist freiwillig.

**Update von 0.4.0 auf 0.5.0:** Die Migration 0006 legt die Einstellung pro Quelle, Sperrregeln und Not-Aus an, `/health` meldet danach Schema-Version 6. Bestehende Quellen bleiben bei „Nur lesen“. Damit ein MCP bei GitHub schreiben kann (✏️ Issues, Kommentare, Entwurfs-PRs, ⚡ Mergen), braucht die GitHub App mehr Rechte: Der Link „Rechte bei GitHub anpassen“ im Quellen-Popup führt zu den Einstellungen der App, danach muss die Installation die neuen Rechte bestätigen. Der Standard-Branch eines Repos muss geschützt sein, sonst legt Data Town dort keine Branches an.

**Update von 0.3.0 auf 0.4.0:** Die Migrationen 0004 und 0005 legen Quellen, MCPs, OAuth und Rechte an, `/health` meldet danach Schema-Version 5. Für Claude und ChatGPT braucht die Instanz HTTPS. Am besten zusätzlich `PUBLIC_URL` auf die Domain setzen (z.B. `https://data-town.firma.de`), damit die OAuth-Adressen fest sind.

**Update von 0.2.0 auf 0.3.0:** Der Login über einen externen Dienst entfällt. Die Einrichtung beginnt deshalb neu, mit einem neuen Einrichtungscode im Log.
