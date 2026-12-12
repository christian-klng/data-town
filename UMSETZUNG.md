# data-town – Umsetzung in Meilensteinen

Stand: 12.12.2026 · Grundlage: [KONZEPT.md](KONZEPT.md)

**Leitlinie:** so früh wie möglich ein echter Durchstich. Ein KI-Client liest über einen MCP echte Daten, und das wird geloggt. Danach wird in die Breite gebaut. Jeder Meilenstein endet mit etwas Testbarem.

Die Aufwände sind relativ zueinander gemeint (S/M/L), nicht in Wochen.

## M0 – Fundament (S)

- Repo-Struktur (TypeScript), Docker-Image, das als `web` und `worker` startet
- `deploy/docker-compose.yml` mit `web`, `worker`, `postgres` (Image mit pgvector)
- Datenbank-Migrationen, die beim Start automatisch laufen
- GitHub Actions: Ein Versions-Tag baut ein Image mit fester Versionsnummer und legt es in die Registry
- Test-Instanz auf Coolify
- Testumgebung: Nextcloud, Dovecot und eine GitHub-Test-Organisation

**Testbar, wenn:** eine leere App per Versionsnummer auf Coolify ausgerollt und aktualisiert wird.

**Stand 12.12.2026: umgesetzt, lokal und auf Coolify getestet.**
- **Erledigt:** Grundgerüst, Migrationen, Gesundheitsprüfung, Dockerfile, Deploy-Vorlage, GitHub Actions (CI + Release), lokale Testumgebung mit Nextcloud und Dovecot.
- **Lokal geprüft** mit der Deploy-Vorlage, so wie Coolify sie startet:
  - Ausrollen von 0.1.0,
  - Update auf 0.1.1 mit neuer Migration, ohne Datenverlust,
  - Rollback ohne Backup wird verweigert.
- **Auf GitHub:**
  - Repo `christian-klng/data-town` und Image sind öffentlich.
  - CI und Release laufen grün.
  - `v0.1.0` erschien noch unter dem alten Namen `access-one`. Ab `v0.1.1` heißt das Image `ghcr.io/christian-klng/data-town`.
- **Auf Coolify:** Test-Instanz mit 0.1.1 läuft, `/health` meldet `ok` (Datenbank, Worker, pgvector). Erreichbar vorerst nur per HTTP unter einer sslip.io-Testadresse.
- **Update auf Coolify:** am 12.12.2026 von 0.1.1 auf 0.2.0 erfolgreich (siehe M1).
- **Noch offen:**
  - GitHub-Test-Organisation (vor M2),
  - HTTPS mit eigener Domain (schon für den Entra-ID-Test in M1 nötig, spätestens vor M2, weil OAuth für MCP HTTPS verlangt).
- **Verschoben nach M1:** Authentik. Es wird erst mit dem OIDC-Login gebraucht. Für Kunden ohne eigenen IdP lässt es sich in Coolify als eigene Ressource aus der mitgelieferten Coolify-Vorlage anlegen, statt es in `deploy/docker-compose.yml` zu bündeln.

## M1 – Login und Grundgerüst (M)

- OIDC-Login, getestet mit Authentik und Microsoft Entra ID
- Rollen Admin, Prüfer, Mitarbeiter; zweiter Faktor für Admins
- Einrichtungsassistent: erster Admin, IdP
- Log der Admin-Änderungen

**Testbar, wenn:** du dich über einen IdP anmeldest und die App einrichtest.

**Stand 12.12.2026: umgesetzt, lokal mit Authentik getestet und als 0.2.0 auf Coolify ausgerollt. Der Login auf Coolify und Entra ID stehen noch aus.**
- **Erledigt:**
  - OIDC-Login (Authorization Code mit PKCE) gegen den IdP des Kunden,
  - Nutzer entstehen beim ersten Login als Mitarbeiter,
  - Rollen Admin, Prüfer, Mitarbeiter, Zugang deaktivieren,
  - zweiter Faktor für Admins,
  - Einrichtungsassistent mit Einrichtungscode aus dem Log,
  - Einstellungen des Login-Dienstes,
  - Log aller Anmeldungen und Admin-Änderungen mit Prüfkette,
  - Oberfläche auf Deutsch.
- **Aus M2 vorgezogen**, weil M1 sie schon braucht:
  - der Tresor, für das Client-Secret des IdP,
  - das nur erweiterbare Log mit Prüfwerten, für die Admin-Änderungen.

  In M2 kommt beim Log nur noch das Protokollieren der MCP-Aufrufe dazu.
- **Wie der zweite Faktor geprüft wird:** über die Angabe des IdP, wie sich jemand angemeldet hat (OIDC-Claim `amr`). Meldet ein IdP das nicht, kann ein Admin die Pflicht abschalten. Das wird protokolliert.
- **Sitzungen** liegen in der Datenbank. Sie enden nach 12 Stunden oder nach 2 Stunden ohne Aktivität, außerdem sofort, wenn sich Rolle oder Zugang ändern.
- **Lokal geprüft:**
  - 41 automatische Tests, darunter der ganze Ablauf gegen einen Test-IdP,
  - Durchlauf im Browser mit Authentik 2026.11 (erster Admin mit zweitem Faktor, Ablehnung ohne zweiten Faktor, Mitarbeiter, Rollenwechsel, Protokoll),
  - Update von 0.1.1 auf das neue Image mit der Deploy-Vorlage.
- **Auf Coolify:** Release 0.2.0 läuft (CI und Release grün). Das Update von 0.1.1 hat die neue Migration eingespielt, `/health` meldet `ok` mit Version 0.2.0 und Schema-Version 2.
- **Noch offen:**
  - Test mit Microsoft Entra ID (braucht einen Entra-Mandanten und HTTPS, weil Entra außer für `localhost` nur `https`-Redirect-URIs annimmt),
  - Einrichtung und Login auf der Coolify-Instanz (braucht einen Login-Dienst, den der Server erreicht, sinnvollerweise mit HTTPS),
  - Wechsel des Hauptschlüssels (das Format ist dafür vorbereitet, die Funktion kommt später).

## M2 – Erster Durchstich (L)

- ~~Tresor (AES-256-GCM, Hauptschlüssel als Coolify-Secret)~~ in M1 umgesetzt
- Connector-Schnittstelle und Zugangs-Modul, inklusive einheitlichem Dokument-Format (Text plus Metadaten) und optionaler Fähigkeit „Änderungen seit …“
- GitHub-Connector, nur 👁 Lesen (GitHub App)
- Synchronisierung der Struktur und Einstufung der Repos
- MCP-Endpunkt `/mcp/<id>` mit eigenem OAuth-Server, inklusive Selbst-Registrierung der Clients und Weiterleitung zum IdP
- Vorlage „Nur lesen“
- Grund-Log protokolliert jeden MCP-Aufruf (nur erweiterbar und mit Prüfwerten seit M1)

**Testbar, wenn:** Claude und ChatGPT sich verbinden, Issues aus einem freigegebenen Repo lesen, ein 🔴-Repo unsichtbar bleibt und alles im Log steht.

**Warum hier:** Der OAuth-Server für MCP ist das größte technische Risiko, weil sich jeder KI-Client etwas anders verhält. Das Grund-Log kommt sofort, weil ab jetzt echte Daten fließen.

## M3 – Rechtemodell vollständig (M)

- drei Ebenen (global → Mitarbeiter → MCP)
- Aktionskatalog mit Stufen 👁 ✏️ ⚡ (⚡ gesperrt)
- Vorlagen und Ansicht „effektive Rechte“
- Schreibziele, ✏️ bei GitHub: Issue, Kommentar, Branch + PR
- Sperrregeln (Mengen, Schreiblimit, Arbeitszeit)
- Not-Aus (global, pro Quelle, pro Mitarbeiter), Token-Widerruf
- Sperre bei Deaktivierung im IdP

**Testbar, wenn:** ein MCP Issues anlegen, aber nicht mergen kann und der Not-Aus sofort greift.

## M4 – Mail und Nextcloud (L)

- IMAP-Connector mit Master-User und App-Passwort pro Mitarbeiter
- Kontozuordnung (Vorschlag über E-Mail-Adresse, Bestätigung durch Admin)
- Grundregel Postfächer: nur das eigene Postfach, gemeinsame Postfächer gezielt freigeben
- Nextcloud-Connector mit technischem Nutzer und KI-Ablage
- Vererbung der Einstufung, Namens-Vorschläge
- Gesundheitsampel mit allen Prüfungen

**Testbar, wenn:** ein MCP nur das eigene Postfach liest und Entwürfe ablegt, aber nicht senden kann.

**Warum erst hier:** Mail enthält die sensibelsten Daten. Bis dahin ist das Rechtemodell vollständig und getestet.

## M5 – Regeln und Benachrichtigungen (M)

- Alarmregeln im Worker
- E-Mail über den SMTP-Server des Kunden, mit Test-Mail-Funktion
- SMS über eine Anbieter-Schnittstelle, mit Rückfall auf E-Mail
- Aufgabenliste
- Standardwerte aus dem Konzept

**Testbar, wenn:** eine Alarmregel ausgelöst wird, eine Mail rausgeht, der MCP gesperrt wird und eine Aufgabe entsteht.

## M6 – Mitbestimmung und Transparenz (M)

- Pseudonymisierte Auswertungen
- Klarnamen nur mit Begründung und Zustimmung eines Prüfers
- Prüfer-Ansicht
- „Meine MCPs“ mit eigenem Log für Mitarbeiter
- Löschfrist (Monatsabschnitte), Export

**Testbar, wenn:** Betriebsrat und DSB die App ansehen können.

## M7 – Betrieb und Pilot (M)

- Hinweis „Update verfügbar“
- Backup vor jeder Migration, Rollback-Test
- Betreiber-Sicht (nur Gesundheit und Version)
- Einrichtungsanleitung inklusive Voraussetzungen (z.B. Nextcloud-Admin)

**Testbar, wenn:** ein Pilotkunde selbst eine Instanz aufsetzt.

## Nach v1

### M8 – Anonymisierung live (M)

- Schritt „Anonymisieren“ in der Pipeline nach dem Filtern (z.B. mit Microsoft Presidio, Deutsch)
- Rechte-Option „🟡 nur anonymisiert lesen“

**Testbar, wenn:** ein MCP eine Mail aus einem 🟡-Ordner liest und Namen sowie Adressen durch Platzhalter ersetzt sind.

Kann vorgezogen werden, z.B. wenn es ein Pilotkunde oder sein Betriebsrat wünscht.

### M9 – Index und Suche (L)

- „Indexieren“ pro Objekt einschalten, nie bei 🔴, bei 🟡 nur anonymisiert
- Aktualisierung über „Änderungen seit …“, Übernahme von Löschungen, eigene Löschfrist, Neuaufbau jederzeit
- Volltextsuche in PostgreSQL, Vektoren mit pgvector
- Entscheidung über das Embedding-Modell: externer Anbieter (AVV) oder lokales Modell (Rechenleistung)
- Suche als MCP-Aktion, gefiltert nach effektiven Rechten und geloggt

**Testbar, wenn:** eine semantische Suche über mehrere Quellen nur freigegebene Treffer liefert und ein in der Quelle gelöschtes Dokument auch aus dem Index verschwindet.

## Parallel: Pilotkunde und Betriebsrat

Eine Betriebsvereinbarung dauert erfahrungsgemäß Wochen bis Monate. Deshalb:
- Den Pilotkunden schon **während M2 und M3** ansprechen.
- Gespräche mit Betriebsrat und DSB parallel starten. Material sind das Konzept, der Regelkatalog und das Logging-Konzept.
- Wünsche aus diesen Gesprächen fließen in M6 ein.
