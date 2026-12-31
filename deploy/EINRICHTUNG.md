# Data Town einrichten

Diese Anleitung richtet sich an die IT eines Unternehmens, das Data Town selbst betreibt. Sie führt von einem leeren Server bis zum ersten KI-Client, der über Data Town Daten liest. Rechnen Sie mit etwa einer Stunde, ohne die Vorbereitung bei den Datenquellen.

Es gibt zwei Wege, beide mit demselben Image:

- **Docker Compose:** ein Server mit Docker, sonst nichts. Die Kurzfassung steht in der [README](../README.md#installation).
- **[Coolify](https://coolify.io):** eine selbst gehostete Plattform für Docker-Anwendungen mit Oberfläche. Sie kümmert sich um HTTPS, Domain, Neustarts und Backups.

Die Schritte unten nennen meist die Oberfläche von Coolify. Mit Docker Compose gilt stattdessen, im Ordner mit der `docker-compose.yml`:

| In Coolify | Mit Docker Compose |
|---|---|
| Wert unter **Environment Variables** setzen | Zeile in `.env` ändern oder ergänzen |
| **Deploy**, neu ausrollen | `docker compose up -d` |
| **Restart** | `docker compose restart` |
| **Logs** von `web` | `docker compose logs web` |
| **Terminal** von `postgres` | `docker compose exec postgres bash` |
| `SERVICE_PASSWORD_64_MASTERKEY` | `DATA_TOWN_MASTER_KEY` |

**Inhalt**

1. [Vorbereitungsliste](#1-vorbereitungsliste)
2. [Instanz anlegen](#2-instanz-anlegen)
3. [Hauptschlüssel sichern](#3-hauptschlüssel-sichern)
4. [Backups einschalten](#4-backups-einschalten)
5. [Ersteinrichtung](#5-ersteinrichtung)
6. [Erste Quellen anbinden](#6-erste-quellen-anbinden)
7. [KI-Client verbinden](#7-ki-client-verbinden)
8. [Betrieb: Update, Rollback, Überwachung](#8-betrieb-update-rollback-überwachung)
9. [Häufige Fehler](#9-häufige-fehler)
10. [Für den Betreiber: betreute Instanzen](#10-für-den-betreiber-betreute-instanzen)

## 1. Vorbereitungsliste

Klären Sie diese Punkte, bevor Sie anfangen. Die Quellen müssen nicht alle am ersten Tag angebunden sein.

**Server und Netz**

- [ ] Ein Linux-Server, entweder mit Docker Compose (Richtwert: 1 CPU-Kern, 1 GB freier Arbeitsspeicher, 5 GB Platte) oder mit [Coolify v4](https://coolify.io/docs/get-started/installation) (Richtwert: 2 CPU-Kerne, 4 GB Arbeitsspeicher, 20 GB Platte).
- [ ] Eine Domain für Data Town, z.B. `data-town.firma.de`, mit einem DNS-Eintrag (A bzw. AAAA) auf den Server. Data Town läuft nur mit HTTPS, das Zertifikat holt Coolify bzw. Caddy automatisch bei Let's Encrypt. Dafür müssen Port 80 und 443 aus dem Internet erreichbar sein.
- [ ] Der Server darf nach außen verbinden zu:
  - den Datenquellen (IMAP meist Port 993, Exchange, Nextcloud und GitHub Port 443, Datenbanken siehe 6),
  - Ihrem Mailserver für den Versand (meist Port 587 oder 465),
  - `api.github.com` für den Hinweis „Update verfügbar“ (abschaltbar, siehe 8),
  - `ghcr.io` zum Laden des Images,
  - freiwillig `gateway.seven.io` für SMS-Alarme.

**Konten und Personen**

- [ ] **Mindestens zwei Admins.** Ein Admin darf seine eigenen MCPs und Rechte nicht selbst freigeben, das tut eine zweite Person. Mit nur einem Admin springt ein Prüfer ein, sonst wird die Freigabe sichtbar markiert.
- [ ] **Ein Prüfer**, z.B. Betriebsrat oder Datenschutzbeauftragte. Prüfer lesen Regeln, Rechte und Protokoll und ändern nichts.
- [ ] Alle Admins haben eine Authenticator-App (z.B. Google Authenticator, Microsoft Authenticator, 1Password). Der zweite Faktor ist für Admins Pflicht.
- [ ] **E-Mail-Versand (empfohlen):** ein SMTP-Konto Ihres Mailservers für Data Town, z.B. `data-town@firma.de`, mit TLS oder STARTTLS. Darüber gehen Einladungen und Alarme raus.
- [ ] **SMS (freiwillig):** ein Konto bei [seven.io](https://www.seven.io) mit API-Schlüssel und Guthaben.

**Pro Datenquelle: wer was tun muss**

| Quelle | Wer | Was |
|---|---|---|
| **Mailserver (IMAP)** | Mail-Admin | **Entweder** einen Master-User einrichten (z.B. bei eigenem Dovecot), mit dem Data Town im Namen der Mitarbeiter auf deren Postfach zugreift, **oder** jeder Mitarbeiter legt später selbst ein App-Passwort in Data Town ab (üblich bei gehostetem Mail). Data Town kann nicht senden, nur Entwürfe ablegen. |
| **Exchange (eigener Server)** | Exchange-Admin | Ein Dienstkonto anlegen, das nur ausgewählte Postfächer lesen kann (Befehle in Abschnitt 6). Exchange ab 2013 SP1, EWS mit Basic über HTTPS muss für dieses Konto erlaubt sein. IMAP braucht es nicht. |
| **Datenbank** | Datenbank-Admin | Einen Benutzer anlegen, der nur die nötigen Tabellen lesen darf (Befehle in Abschnitt 6). PostgreSQL, MySQL, MariaDB, ClickHouse, MongoDB oder Supabase, erreichbar für den Server von Data Town. |
| **Nextcloud** | **Nextcloud-Nutzer** | Ein Konto **ohne Admin-Rechte** wählen: ein eigenes für Data Town, z.B. `data-town`, oder ein bestehendes. Als dieses Konto ein App-Passwort erzeugen (Persönliche Einstellungen → Sicherheit). Data Town übernimmt alle Ordner und Kalender, die das Konto sieht (eigene und mit ihm geteilte), zunächst gesperrt. Was die KI lesen darf, stufen Sie danach in Data Town ein. |
| **GitHub** | **Owner der Organisation** | Data Town legt beim Anbinden eine GitHub App an (ein Klick). Ein Owner muss sie danach in der Organisation installieren und die Repos auswählen. Damit KI Pull Requests anlegen darf, muss der Standard-Branch geschützt sein (Branch protection). |

Was Data Town darf, ist bei der Quelle selbst schon auf das Nötigste beschränkt. Die Regeln in Data Town kommen obendrauf.

## 2. Instanz anlegen

**Mit Docker Compose:** die vier Schritte in der [README](../README.md#installation), danach weiter mit Abschnitt 3.

**Mit Coolify:**

1. In Coolify ein Projekt öffnen oder anlegen, z.B. „Data Town“, dann **+ New** → **Docker Compose Empty**.
2. Den Inhalt von [`deploy/docker-compose.yml`](docker-compose.yml) aus diesem Repo einfügen und speichern. Sie brauchen keinen Zugriff auf das Repo, das Image ist öffentlich.
3. Unter **Environment Variables** zwei Werte setzen:

   | Variable | Wert |
   |---|---|
   | `DATA_TOWN_IMAGE` | `ghcr.io/christian-klng/data-town` |
   | `DATA_TOWN_VERSION` | die aktuelle Version, z.B. `0.7.0` (die neueste steht unter [Releases](https://github.com/christian-klng/data-town/releases)). Nie `latest`. |

   Datenbanknutzer, Datenbankpasswort, Hauptschlüssel und eine vorläufige Domain erzeugt Coolify selbst (Variablen, die mit `SERVICE_` beginnen). Diese Werte nicht ändern (den Hauptschlüssel nur wie in 8 beschrieben).

   Die übrigen Variablen sind freiwillig:

   | Variable | Bedeutung |
   |---|---|
   | `PUBLIC_URL` | öffentliche Adresse, z.B. `https://data-town.firma.de`. Empfohlen, damit die Adressen für KI-Clients fest sind. |
   | `UPDATE_CHECK` | `false` schaltet den Hinweis „Update verfügbar“ und damit die tägliche Abfrage bei GitHub ab. |
   | `DATA_TOWN_RESTORE` | nur für einen Rollback, siehe 8. Sonst leer lassen. |
   | `DATA_TOWN_MANAGED` | nur bei betreuten Instanzen, siehe 10. |
   | `LOG_LEVEL` | `info` (Standard), für die Fehlersuche `debug`. |

4. Beim Dienst **web** unter **Domains** Ihre Domain mit `https://` eintragen, z.B. `https://data-town.firma.de`. Coolify leitet sie auf Port 3000 von `web` und holt das Zertifikat. Die Dienste `worker` und `postgres` bekommen keine Domain.
5. **Deploy**. Beim ersten Mal lädt Coolify die Images, das dauert ein bis zwei Minuten.
6. Prüfen: `https://data-town.firma.de/health` im Browser öffnen. Erwartet wird etwa:

   ```json
   {"status":"ok","version":"0.7.0","database":{"ok":true,"schemaVersion":10},"worker":{"ok":true,"lastSeen":"…"}}
   ```

   `degraded` heißt: Die App läuft, der Hintergrundprozess `worker` fehlt noch. Nach einer Minute erneut prüfen.

## 3. Hauptschlüssel sichern

Data Town verschlüsselt alle Zugangsdaten zu Ihren Quellen, die Schlüssel des zweiten Faktors und die SMTP- und SMS-Zugänge mit einem Hauptschlüssel. Er liegt nur in Coolify bzw. in `.env`, **nicht in der Datenbank und nicht in den Backups**.

1. In Coolify unter **Environment Variables** den Wert von `SERVICE_PASSWORD_64_MASTERKEY` kopieren.
2. Getrennt von den Backups aufbewahren, z.B. im Passwort-Manager der IT oder ausgedruckt im Tresor.
3. **Nie einfach ändern**, sondern nur wie unter [Hauptschlüssel wechseln](#hauptschlüssel-wechseln) beschrieben. Mit einem anderen Schlüssel kann Data Town gespeicherte Geheimnisse nicht mehr lesen. Die Quellen müssten neu angebunden werden, und alle Nutzer müssten ihren zweiten Faktor neu einrichten.

Ein Backup ohne diesen Schlüssel ist nur zum Teil brauchbar.

## 4. Backups einschalten

Es gibt zwei Arten von Backups:

- **Vor jedem Update** sichert Data Town die Datenbank selbst, bevor es Datenbankänderungen einspielt. Die Dateien liegen im Volume `data-town-backups` (im Container unter `/backups`), die letzten 5 bleiben erhalten. Schlägt das Backup fehl, startet die neue Version nicht, und die Datenbank bleibt unverändert. Diese Backups dienen dem Rollback (siehe 8), nicht dem Schutz vor Plattenausfall.
- **Täglich** sichert der Server die Datenbank. Das müssen Sie einmal einschalten. Mit Docker Compose: die [Cron-Zeile aus der README](../README.md#tägliches-backup). In Coolify:
  1. In der Ressource den Dienst **postgres** öffnen → **Backups**.
  2. Einen Zeitplan anlegen, z.B. täglich um 3 Uhr (`0 3 * * *`).
  3. Am besten zusätzlich einen S3-Speicher außerhalb des Servers eintragen (Coolify: **Storages**), damit die Backups einen Ausfall des Servers überstehen.
  4. Einmal **Backup Now** auslösen und prüfen, dass eine Datei entsteht.

Bewahren Sie die täglichen Backups so lange auf, wie es Ihre Betriebsvereinbarung für das Protokoll vorsieht.

## 5. Ersteinrichtung

1. In Coolify die **Logs** des Dienstes `web` öffnen. Dort steht eine Zeile mit `Einrichtungscode` und einem Code der Form `XXXX-XXXX-XXXX`.
2. `https://data-town.firma.de` öffnen und dem Assistenten folgen:
   1. Einrichtungscode eingeben (nach 10 Fehlversuchen ist die Eingabe 15 Minuten gesperrt),
   2. ersten Admin anlegen: Name, E-Mail-Adresse, Passwort mit mindestens 12 Zeichen,
   3. zweiten Faktor einrichten: QR-Code mit der Authenticator-App scannen, Code eingeben. **Die 10 Wiederherstellungscodes sicher aufbewahren**, sie ersetzen das Handy, falls es verloren geht,
   4. E-Mail-Versand eintragen (SMTP-Server, Port, Absender, Zugang) und eine Test-Mail an sich selbst schicken. Der Schritt lässt sich überspringen und später unter **Regeln** → **Benachrichtigungen** nachholen.
3. Unter **Nutzer** den zweiten Admin und den Prüfer anlegen. Jede Person bekommt einen Einladungslink, 7 Tage gültig und nur einmal nutzbar. Mit eingerichtetem E-Mail-Versand verschickt Data Town ihn per **Per E-Mail senden**, sonst geben Sie ihn selbst weiter.
4. Unter **Mein Konto** die eigene Handynummer eintragen, wenn Alarme auch per SMS kommen sollen (nur Admins, SMS unter **Regeln** einrichten).
5. Mitarbeiter, die KI nutzen sollen, unter **Nutzer** anlegen und einladen.

## 6. Erste Quellen anbinden

Im Stadtplan steht unten rechts der Knopf **+ Quelle anbinden**. Er öffnet ein Fenster mit allen Quellen, danach den Assistenten der gewählten Quelle. Nach dem Anbinden synchronisiert Data Town die Struktur (Ordner, Repos). Neue Objekte sind ⬜ **nicht eingestuft** und damit für KI gesperrt, bis ein Admin sie unter **Einstufung** einstuft:

- 🟢 öffentlich und ⚪ intern: frei vergebbar,
- 🟡 personenbezogen: vergebbar, überall markiert und von Alarmregeln beobachtet,
- 🔴 gesperrt: für KI unsichtbar, z.B. Gehalt, Bewerbungen, Gesundheit.

Danach bekommt jede Person im Personen-Popup Rechte pro Objekt: 👁 lesen, ✏️ schreiben (nur an feste Schreibziele), ⚡ heikle Aktionen.

**Mailserver (IMAP)**
- Typ „Mail“, Name, IMAP-Server, Port (993 mit TLS oder 143 mit STARTTLS).
- **Mit Master-User:** Master-User, sein Passwort und ein vorhandenes Postfach zum Prüfen eintragen. Bei Dovecot je nach Konfiguration das Häkchen „postfach*master“ setzen.
- **Ohne Master-User:** Jeder Mitarbeiter hinterlegt unter **Mein Konto** ein App-Passwort für sein Postfach.
- Jede Person bekommt automatisch das Postfach mit ihrer E-Mail-Adresse. Gemeinsame Postfächer legt der Admin im Quellen-Popup an.
- Alle Postfächer erscheinen als ⬜ nicht eingestuft. Nach dem Einstufen kann ein Admin sie freigeben, auch das Postfach einer Person für Kollegen. Klären Sie vorher, was bei Ihnen zulässig ist (Datenschutz, Betriebsrat), vor allem mit Master-User: Dort hinterlegt niemand selbst ein Passwort.

**Exchange (eigener Server)**
- Für einen Exchange-Server im eigenen Haus ab 2013 SP1, nicht für Microsoft 365. Data Town liest Mails und Kalender über EWS (`/EWS/Exchange.asmx`). Es sendet, ändert und markiert nichts.
- **Dienstkonto:** Der Exchange-Admin legt ein normales Konto an, z.B. `svc-datatown`, ohne Admin-Rechte, und eine Verteilergruppe mit den Postfächern, die Data Town erreichen darf. Danach in der Exchange Management Shell:

  ```powershell
  $gruppe = (Get-DistributionGroup "Data Town Postfaecher").DistinguishedName
  New-ManagementScope -Name "Data Town" -RecipientRestrictionFilter "MemberOfGroup -eq '$gruppe'"
  New-ManagementRoleAssignment -Name "Data Town" -Role ApplicationImpersonation -User "svc-datatown" -CustomRecipientWriteScope "Data Town"
  ```

  **Ohne die Begrenzung (`-CustomRecipientWriteScope`) erreicht das Konto alle Postfächer der Firma.** Data Town kann das nicht prüfen. Mitglieder zählen nur direkt, nicht über verschachtelte Gruppen.
- **Anbinden:** Kachel „Exchange“, Name, Server (z.B. `mail.firma.de`), Dienstkonto (`FIRMA\svc-datatown`), sein Passwort und ein vorhandenes Postfach zum Prüfen.
- Jede Person bekommt automatisch das Postfach mit ihrer E-Mail-Adresse, wenn das Dienstkonto es erreicht. Gemeinsame Postfächer legt der Admin im Quellen-Popup an, ohne Passwort.
- Alle Postfächer erscheinen als ⬜ nicht eingestuft. Klären Sie vor dem Freigeben, was bei Ihnen zulässig ist (Datenschutz, Betriebsrat): Hier hinterlegt niemand selbst ein Passwort.
- **Kalender:** Jeder Kalender eines zugeordneten Postfachs erscheint als eigenes Objekt, ebenfalls ⬜. Er übernimmt nichts vom Postfach: Wer Mails freigibt, gibt damit keinen Kalender frei. Als „Privat“ oder „Persönlich“ markierte Termine sieht die KI nie, „Vertraulich“ nur als „Belegt“. Der Geburtstagskalender wird nicht übernommen. Einladungen im Posteingang sind Mails und folgen der Freigabe des Ordners.
- Läuft das Passwort des Dienstkontos ab, wird die Quelle rot.

**Datenbank**
- Kachel „Datenbank“, dann PostgreSQL (Port 5432), MySQL oder MariaDB (3306), ClickHouse (HTTP-Schnittstelle, 8443 mit und 8123 ohne TLS) oder MongoDB (27017, oder SRV-Adresse wie bei Atlas).
- **Verschlüsselung oder Passwort ist Pflicht**, am besten beides. Ohne TLS sind Daten und Passwort unterwegs nicht geschützt, die Quelle bleibt dann gelb.
- **Benutzer:** ein eigener für Data Town, der nur lesen darf. Darf er schreiben, wird die Quelle rot. Beispiele:

  ```sql
  -- PostgreSQL
  create role data_town_leser login password '…';
  grant usage on schema public to data_town_leser;
  grant select on public.artikel, public.bestellungen to data_town_leser;

  -- MySQL und MariaDB
  create user 'data_town_leser'@'%' identified by '…';
  grant select on shop.artikel to 'data_town_leser'@'%';

  -- ClickHouse
  create user data_town_leser identified by '…';
  grant select on shop.artikel to data_town_leser;
  ```

  ```js
  // MongoDB (mongosh, in der Datenbank admin)
  db.createUser({ user: "data_town_leser", pwd: "…", roles: [{ role: "read", db: "shop" }] })
  ```

- Alle lesbaren Tabellen und Ansichten (bei MongoDB: Sammlungen) erscheinen als ⬜ nicht eingestuft. Neue Tabellen übernehmen die Stufe ihres Schemas bzw. ihrer Datenbank.
- Die KI kann Tabellen auflisten, ihren Aufbau ansehen und Zeilen lesen (Spalten, Filter, Sortierung). Freies SQL gibt es nicht, geschrieben wird nie.
- **Einzelne Spalten sperren:** in der Datenbank eine Ansicht ohne diese Spalten anlegen und nur die Ansicht freigeben.
- **Zeilenschutz (Row Level Security):** Gibt es für den Benutzer keine passende Richtlinie, liefert PostgreSQL ohne Fehlermeldung keine Zeilen. Data Town nennt solche Tabellen und wird gelb.
- **Supabase:** eigener Eintrag im Dropdown. Das SQL für den Benutzer `data_town_leser` zeigt das Formular, es läuft im SQL Editor von Supabase. Danach Projekt-Kennung, Adresse des **Session-Poolers** (in Supabase unter „Connect“) und das Passwort dieses Benutzers eintragen. Der Server von Data Town braucht dafür Port 5432 nach außen. Verschlüsselung und Zertifikatsprüfung sind immer an. Interne Schemas wie `auth` und `storage` erscheinen nie, Dateien aus Supabase Storage auch nicht.

**Nextcloud**
- Typ „Nextcloud“, Name, Adresse der Nextcloud, Nextcloud-Konto (Nutzer-ID oder E-Mail) und dessen App-Passwort.
- Alle Ordner und Kalender des Kontos erscheinen als ⬜ nicht eingestuft. Erst nach dem Einstufen und mit einem Recht kann die KI sie lesen.
- **Kalender:** Kalender von Kollegen in der Nextcloud mit dem Konto teilen. Zum Lesen genügt Leserecht, zum Anlegen (✏️), Ändern und Löschen (⚡, mit zweiter Person) braucht das Konto Schreibrecht. Gelöschtes landet im Papierkorb der Nextcloud. Serientermine und Termine mit Teilnehmern kann die KI nur lesen. Als „privat“ markierte Termine sieht die KI nie, „vertrauliche“ nur als „Belegt“. Einladungen verschickt Data Town nicht. Geburtstagskalender, Aufgabenlisten und abonnierte Kalender werden nicht übernommen.
- Die Ampel wird rot, wenn das Konto Nextcloud-Admin ist.

**GitHub**
- Typ „GitHub“, Name und die Organisation. Data Town führt Sie zu GitHub, legt dort eine eigene GitHub App an und kommt zurück.
- Ein Owner installiert die App über den angezeigten Link in der Organisation und wählt die Repos aus.
- Standardmäßig darf die App nur lesen. Mehr Rechte stellen Sie im Quellen-Popup ein und bestätigen sie danach bei GitHub.

**Gmail**
- Kachel „Gmail“: die Mail-Quelle mit `imap.gmail.com`, Port 993 und App-Passwort pro Person.
- Jede Person schaltet in ihrem Google-Konto die Bestätigung in zwei Schritten ein, erzeugt unter myaccount.google.com/apppasswords ein App-Passwort und hinterlegt es unter **Mein Konto**.

**Notion, Miro, Microsoft Teams**

Diese Quellen melden sich per OAuth an. Dafür legen Sie beim Anbieter eine eigene App an. Data Town nutzt ein Konto pro Quelle und sieht nur, was dieses Konto sieht. Alle drei beginnen nur lesend (👁). Bei Notion und Miro geht auch ✏️, bei Teams ⚡.

- Der Assistent zeigt die **Rückleitungs-Adresse**, `https://<Ihre Domain>/api/sources/oauth/callback`. Tragen Sie sie beim Anbieter genau so ein. Dafür muss `PUBLIC_URL` gesetzt sein.
- **Notion:** Unter notion.so/profile/integrations eine **öffentliche** Integration anlegen, Fähigkeit „Inhalte lesen“, Rückleitungs-Adresse eintragen. OAuth Client ID und Secret in Data Town eintragen. Beim Anmelden wählen Sie die Seiten, die Data Town sehen darf. Seiten und Datenbanken erscheinen als Baum.
  - **Schreiben (✏️):** Soll die KI Unterseiten und Einträge anlegen oder Text anhängen, geben Sie der Integration bei Notion zusätzlich die Fähigkeit „Inhalte einfügen“, nicht „Inhalte aktualisieren“. War die Quelle schon verbunden, wählen Sie danach im Menü des Quellen-Popups **Neu verbinden**. Dann ✏️ bei „Global“ einschalten und den Personen geben, der MCP braucht die Vorlage „Lesen + Entwürfe“. Vorhandenes ändert oder löscht Data Town nicht.
- **Miro:** Unter Miro → Einstellungen → Apps eine App anlegen, Scope `boards:read`, „Expire user authorization token“ einschalten, Rückleitungs-Adresse eintragen. Client ID und Secret in Data Town eintragen. Beim Anmelden wählen Sie das Team. Boards erscheinen als Objekte, Bereiche (Spaces) als Ordner darüber.
  - **Bereiche benennen:** Miro nennt Data Town nur die Kennung eines Bereichs, deshalb heißt er zuerst z.B. „Bereich 4711“. Den richtigen Namen tragen Sie über den Stift neben dem Bereich ein, unter **Einstufung** oder im Quellen-Fenster. Er bleibt bei jeder Synchronisierung. Benennen Sie den Bereich in Miro um, ziehen Sie den Namen hier nach.
  - **Vererbung:** Boards übernehmen Einstufung und Rechte vom Bereich, bis Sie am Board etwas Eigenes setzen. Vorher eingestufte Boards behalten ihre Stufe.
  - **Schreiben (✏️):** Soll die KI Haftnotizen, Text und Rahmen anlegen, ergänzen Sie in der Miro-App den Scope `boards:write` und wählen danach im Menü des Quellen-Popups **Neu verbinden**. Dann ✏️ einschalten wie bei Notion. Der Scope erlaubt bei Miro auch Ändern und Löschen, Data Town bietet der KI aber nur das Anlegen an.
- **Microsoft Teams:** Im Entra Admin Center unter „App-Registrierungen“ eine App registrieren, Plattform „Web“ mit der Rückleitungs-Adresse. Unter „API-Berechtigungen“ für Microsoft Graph delegiert `Team.ReadBasic.All`, `Channel.ReadBasic.All` und `ChannelMessage.Read.All` hinzufügen und die **Administratorzustimmung** erteilen. Unter „Zertifikate & Geheimnisse“ einen geheimen Schlüssel anlegen. In Data Town Anwendungs-ID, den **Wert** des Schlüssels und den Tenant (Domain oder Verzeichnis-ID) eintragen. Teams und Kanäle erscheinen als Baum.
  - **Senden (⚡):** Soll die KI Nachrichten senden und beantworten, in dieser Reihenfolge: in der Entra-App delegiert `ChannelMessage.Send` hinzufügen, in Data Town ⚡ bei „Global“ einschalten (eine zweite Person gibt frei), danach **Neu verbinden**. Erst dabei verlangt Data Town das Senderecht. Dann ⚡ den Personen geben, der MCP braucht die Vorlage „Lesen + Entwürfe + Ausführen“. Nachrichten sind sofort für alle im Kanal sichtbar und erscheinen unter dem angemeldeten Konto, mit einer Fußzeile, für wen sie erstellt wurden.
- Lehnt der Anbieter den Zugang später ab (widerrufen, abgelaufen, Secret erneuert), wird die Quelle 🔴. Im Quellen-Popup **Neu verbinden** wählen. Einstufung und Rechte bleiben erhalten.

**Andere Quelle (Anbindung prüfen)**
- Fehlt eine Quelle, wählen Sie die Kachel **Andere Quelle**, geben die Adresse des Servers ein und beschreiben kurz, was angebunden werden soll. Zugangsdaten braucht es nicht.
- Data Town prüft aus dem Netz der Instanz, ob der Server erreichbar ist, sein Zertifikat, die angebotenen Anmeldearten und bekannte Schnittstellen (z.B. Exchange, SharePoint, CalDAV, WordPress).
- Mit **Bericht kopieren** geben Sie das Ergebnis selbst an den Anbieter von Data Town weiter, gesendet wird nichts. Name und IP-Adresse des Servers sind ersetzt, Ihre Beschreibung steht unverändert darin.
- Nicht geprüft werden die Instanz selbst und ihr Docker-Netz, bei betreuten Instanzen (`DATA_TOWN_MANAGED=true`) auch keine internen Netze. Höchstens 10 Prüfungen in 10 Minuten.

## 7. KI-Client verbinden

Jeder Mitarbeiter hat einen oder mehrere **MCPs**, das sind persönliche Zugänge für einen KI-Client.

1. Ein Admin legt im Personen-Popup im Reiter **MCPs** einen MCP an, z.B. mit der Vorlage „Nur lesen“. Den MCP eines Admins gibt ein anderer Admin frei.
2. Die Person kopiert die **Verbindungsadresse** (`https://data-town.firma.de/mcp/…`) aus „Meine MCPs“ bzw. dem Reiter MCPs.
3. Im KI-Client einen eigenen Connector mit dieser Adresse hinzufügen:
   - **Claude:** Einstellungen → Connectors → eigenen Connector hinzufügen, Adresse einfügen.
   - **ChatGPT:** Einstellungen → Apps/Connectors → im Entwicklermodus einen eigenen Connector mit der Adresse anlegen.
4. Der Client öffnet die Anmeldung von Data Town. Die Person meldet sich mit ihrem Konto an und stimmt zu. Ab jetzt steht jeder Zugriff im Protokoll.

## 8. Betrieb: Update, Rollback, Überwachung

### Update

Ist eine neuere Version erschienen, sehen Admins einen Punkt am Konto-Menü und dort „Update verfügbar“ mit einem Link zu den Release-Notes.

1. Release-Notes lesen, ob die Version besondere Hinweise hat.
2. In Coolify `DATA_TOWN_VERSION` auf die neue Version setzen, z.B. `0.8.0`.
3. **Deploy**.

Beim Start sichert Data Town die Datenbank nach `/backups` und spielt danach die Datenbankänderungen ein. Übersprungene Versionen sind kein Problem, es wird alles Fehlende nachgeholt. Im Log von `web` stehen `Backup angelegt` mit dem Dateinamen und `Datenbank bereit`. Danach `/health` prüfen: neue Version, `status` `ok`.

### Rollback

Läuft die neue Version nicht wie erwartet, gehen Sie auf die vorherige zurück. Die Datenbank muss dabei auf den Stand vor dem Update zurück, sonst startet die ältere Version nicht.

1. Im Log von `web` den Namen des Backups suchen, das beim Update entstanden ist, z.B. `2026-12-14T08-00-00Z_vor-0.8.0_schema-10.dump`. Startet die alte Version wegen einer zu neuen Datenbank nicht, listet ihre Fehlermeldung alle vorhandenen Backups auf.
2. In Coolify setzen:
   - `DATA_TOWN_VERSION` auf die vorherige Version, z.B. `0.7.0`,
   - `DATA_TOWN_RESTORE` auf den Dateinamen des Backups (nur der Name, ohne Pfad).
3. **Deploy**.

Data Town sichert dann zuerst den aktuellen Stand als `…_vor-wiederherstellung_….dump`, damit nichts verloren geht, was seit dem Update entstanden ist, z.B. Protokolleinträge. Danach spielt es das Backup ein. Schlägt das fehl, bleibt die Datenbank unverändert. Die Wiederherstellung steht im Protokoll. Im Log von `web` steht `Backup eingespielt`.

Danach können Sie `DATA_TOWN_RESTORE` wieder leeren. Bleibt die Variable stehen, passiert nichts mehr, Data Town schreibt nur eine Warnung ins Log.

Derselbe Weg stellt auch ohne Versionswechsel einen früheren Stand her: Nur `DATA_TOWN_RESTORE` setzen und neu ausrollen.

**Wichtig:** Alles, was zwischen Update und Rollback in Data Town geändert wurde (Rechte, Einstufungen, neue Nutzer), ist danach nicht mehr in der laufenden Datenbank. Es steht nur noch in der Datei `…_vor-wiederherstellung_….dump`.

### Tägliches Backup einspielen

Für Docker Compose und die Cron-Zeile aus der README. `backup-1.dump` durch die gewünschte Datei ersetzen (1 ist Montag, 7 ist Sonntag). Alles, was seit dem Backup geändert wurde, geht dabei verloren, deshalb sichert der zweite Befehl vorher den aktuellen Stand.

```bash
docker compose stop web worker
docker compose exec -T postgres pg_dump -Fc -U data_town data_town > vor-wiederherstellung.dump
docker compose exec -T postgres sh -c "{ echo 'drop schema public cascade; create schema public;'; pg_restore -f -; } | psql -v ON_ERROR_STOP=1 --single-transaction -q -o /dev/null -U data_town -d data_town" < backup-1.dump
docker compose up -d
```

Bei einem Fehler bleibt die Datenbank, wie sie war. Die Instanz braucht denselben Hauptschlüssel wie zur Zeit des Backups. In Coolify spielen Sie Backups über die Oberfläche des Dienstes `postgres` ein.

### Hauptschlüssel wechseln

Nötig, wenn der Schlüssel in falsche Hände geraten sein könnte oder jemand mit Zugriff auf Coolify oder den Server das Unternehmen verlässt.

1. Einen neuen Schlüssel erzeugen und wie in Abschnitt 3 sichern:

   ```bash
   openssl rand -hex 32
   ```

2. In Coolify setzen:
   - `DATA_TOWN_MASTER_KEY_OLD` auf den **bisherigen** Wert von `SERVICE_PASSWORD_64_MASTERKEY`,
   - `SERVICE_PASSWORD_64_MASTERKEY` auf den **neuen** Schlüssel.
3. **Deploy**. Beim Start verschlüsselt Data Town alle gespeicherten Geheimnisse neu. Im Log von `web` oder `worker` steht `Hauptschlüssel gewechselt`, im Protokoll ebenfalls. Passt ein Eintrag zu keinem der beiden Schlüssel, startet Data Town nicht und ändert nichts.
4. Prüfen, ob die Anmeldung mit zweitem Faktor klappt und die Quellen 🟢 sind.
5. `DATA_TOWN_MASTER_KEY_OLD` leeren und noch einmal **Deploy**.

**Den alten Schlüssel aufbewahren,** solange es Backups aus der Zeit davor gibt: Sie sind noch mit ihm verschlüsselt. Wird ein solches Backup eingespielt, beim selben Deploy `DATA_TOWN_MASTER_KEY_OLD` auf den alten Schlüssel setzen.

**Nach einem echten Vorfall** reicht der Wechsel nicht. Wer den alten Schlüssel und eine alte Kopie der Datenbank hat, kann die damaligen Zugänge weiter lesen. Dann auch die Zugänge bei den Quellen erneuern und den zweiten Faktor neu einrichten.

### Notweg: Rollback auf eine Version vor 0.7.0

Versionen vor 0.7.0 kennen `DATA_TOWN_RESTORE` noch nicht. Für sie geht es über das Terminal des Datenbank-Containers.

1. `DATA_TOWN_VERSION` auf die alte Version setzen und **Deploy**. `web` und `worker` starten dann nicht und melden, die Datenbank sei neuer als die App.
2. In Coolify **Terminal** öffnen, den Container `postgres` wählen.
3. Die Backups anzeigen:

   ```bash
   ls -l /backups
   ```

4. Sicherheitshalber den aktuellen Stand sichern:

   ```bash
   pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /var/lib/postgresql/vor-wiederherstellung.dump
   ```

5. Das Backup in einer einzigen Transaktion einspielen. `DATEI` durch den Namen ersetzen. Bei einem Fehler bleibt die Datenbank, wie sie war.

   ```bash
   { echo 'drop schema public cascade; create schema public;'; pg_restore -f - /backups/DATEI; } | psql -v ON_ERROR_STOP=1 --single-transaction -q -o /dev/null -U "$POSTGRES_USER" -d "$POSTGRES_DB"
   ```

6. `web` und `worker` starten danach von selbst. Sonst in Coolify **Restart**.

### Überwachung

- **`/health`** meldet `ok`, `degraded` (Hintergrundprozess fehlt) oder `down` (Datenbank nicht erreichbar, HTTP 503). Es enthält nur Zustand und Version, keine Daten.
- **Mit Docker Compose:** `https://<domain>/health` von einem anderen Gerät aus überwachen lassen, z.B. mit Uptime Kuma.
- **Benachrichtigungen von Coolify:** Unter **Notifications** einen Kanal einrichten (E-Mail, Telegram, Discord …) und **Container Status Changes** einschalten. Dann meldet Coolify, wenn ein Dienst ausfällt oder „unhealthy“ wird. Fällt Data Town aus, fallen alle MCPs aus.
- **Not-Aus:** Bei einem Verdacht stoppt der rote Knopf in der Navigation sofort alle MCPs, ohne die App anzuhalten.

## 9. Häufige Fehler

| Beobachtung | Ursache und Lösung |
|---|---|
| Kein Einrichtungscode im Log | Die Einrichtung ist schon abgeschlossen, oder Sie sehen die Logs von `worker` oder `postgres`. Im Log von `web` nach „Einrichtungscode“ suchen. Solange die Einrichtung offen ist, erzeugt jeder Neustart von `web` einen neuen Code, der alte gilt dann nicht mehr. |
| `/health` meldet `degraded` | Der Dienst `worker` läuft nicht oder hat sich seit über 90 Sekunden nicht gemeldet. In Coolify seine Logs ansehen und ihn neu starten. |
| `web` startet nicht: „Die Datenbank ist neuer als die App“ | Die Version wurde zurückgesetzt, ohne ein Backup einzuspielen. Siehe 8, Rollback. Die Fehlermeldung listet die Backups auf. |
| `web` startet nicht: „Backup … fehlgeschlagen“ | Vor einem Update konnte kein Backup angelegt werden, z.B. weil die Platte voll ist. Die Datenbank ist unverändert. Platz schaffen, erneut ausrollen. Bis dahin läuft die alte Version weiter, wenn Sie `DATA_TOWN_VERSION` zurücksetzen. |
| Nach dem Ändern des Hauptschlüssels klappen zweiter Faktor und Quellen nicht mehr | `DATA_TOWN_MASTER_KEY_OLD` fehlt. Den bisherigen Schlüssel dort eintragen und neu ausrollen (siehe 8). |
| `web` startet nicht: „DATA_TOWN_MASTER_KEY fehlt“ | Die Variable `SERVICE_PASSWORD_64_MASTERKEY` wurde gelöscht. Den gesicherten Wert wieder eintragen (siehe 3). |
| Quelle bleibt rot | Im Quellen-Popup unter „Zustand“ steht, welche Prüfung fehlschlägt: nicht erreichbar (Firewall, Adresse), Zugang ungültig (Passwort, App-Passwort widerrufen), mehr Rechte als vorgesehen (z.B. Nextcloud-Konto ist Admin). |
| „Data Town ist nur über HTTPS erreichbar“ (403) | Beim Dienst `web` steht die Domain mit `http://`. In Coolify auf `https://` ändern und neu ausrollen. Steht ein weiterer Proxy oder ein CDN davor, muss auch dessen Verbindung zu Coolify über HTTPS laufen. |
| `web` startet nicht: „PUBLIC_URL muss mit https:// beginnen“ | `PUBLIC_URL` auf die Adresse mit `https://` ändern oder leer lassen. |
| Claude oder ChatGPT können sich nicht verbinden | Die Instanz muss per HTTPS erreichbar sein. `PUBLIC_URL` auf die Domain setzen. Der MCP muss aktiv und freigegeben sein. |
| Keine Alarm-Mails | Unter **Regeln** → **Benachrichtigungen** den E-Mail-Versand prüfen und eine Test-Mail schicken. Der Server muss den SMTP-Server erreichen. |
| Kein Hinweis „Update verfügbar“ | Er erscheint nur für Admins, höchstens einmal am Tag aktualisiert. `UPDATE_CHECK=false` schaltet ihn ab. Der Server muss `api.github.com` erreichen. |

## 10. Für den Betreiber: betreute Instanzen

Bei einer betreuten Instanz läuft Data Town auf dem Coolify des Betreibers, der Kunde nutzt nur die Oberfläche.

- **Vertrag:** Mit jedem Kunden einen Auftragsverarbeitungsvertrag (AVV) schließen.
- **Anlegen** wie in Abschnitt 2, als eigene Ressource pro Kunde. Zusätzlich `DATA_TOWN_MANAGED=true`: Der Hinweis „Update verfügbar“ sagt dann „Der Betreiber spielt Updates ein“. Hauptschlüssel und Backups wie in 3 und 4, pro Kunde getrennt.
- **Netz:** Dem Kunden die feste ausgehende IP des Servers nennen, damit er sie in seiner Firewall für Mailserver und Nextcloud freigibt. Wer seine Quellen nicht nach außen öffnen will, betreibt Data Town selbst.
- **Einrichtungscode:** Der Betreiber liest ihn aus dem Log und gibt ihn dem ersten Admin des Kunden. Die Einrichtung selbst macht der Kunde.
- **Updates:** Der Betreiber erhöht `DATA_TOWN_VERSION` in Coolify, siehe 8.
- **Betreiber-Sicht:** Eine eigene Ressource aus [`deploy/operator/docker-compose.yml`](operator/docker-compose.yml) zeigt alle Instanzen mit Zustand und Version, nie Kundendaten oder Logs.
  - In `OPERATOR_INSTANCES` die Instanzen eintragen, z.B. `Kunde A=https://data-town.kunde-a.de, Kunde B=https://dt.kunde-b.de`.
  - Selbst betriebene Instanzen nur eintragen, wenn der Kunde zustimmt.
  - Anmeldung im Browser mit beliebigem Nutzernamen und dem Passwort aus `SERVICE_PASSWORD_64_OPERATOR`.
  - Die Betreiber-Sicht fragt jede Minute das öffentliche `/health` ab.
