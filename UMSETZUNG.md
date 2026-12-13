# data-town – Umsetzung in Meilensteinen

Stand: 13.12.2026 · Grundlage: [KONZEPT.md](KONZEPT.md)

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
- **HTTPS mit eigener Domain:** seit 13.12.2026 unter `https://my.ai-up.town`, Zertifikat von Let's Encrypt über Coolify. HTTP leitet auf HTTPS um.
- **Noch offen:**
  - GitHub-Test-Organisation (vor dem Test von M2).

## M1 – Login und Grundgerüst (M)

- Eigene Konten: Admins legen Nutzer an, Einladungslink, Passwort, zweiter Faktor per Authenticator-App
- Rollen Admin, Prüfer, Mitarbeiter; zweiter Faktor für Admins Pflicht
- Einrichtungsassistent: erster Admin mit zweitem Faktor
- Log der Anmeldungen und Admin-Änderungen

**Testbar, wenn:** du die App einrichtest, Nutzer einlädst und dich mit Passwort und zweitem Faktor anmeldest.

**Kurswechsel am 12.12.2026:** Zuerst lief der Login über einen externen Login-Dienst (OIDC, Version 0.2.0, lokal mit Authentik getestet). Auf deinen Wunsch hat die App jetzt nur noch eigene Konten, ohne externen Dienst. Die Migration 0003 baut bestehende Instanzen um: Die Einrichtung beginnt neu, Nutzer mit E-Mail-Adresse bleiben erhalten (ohne Passwort).

**Stand 13.12.2026: umgesetzt, lokal getestet und auf Coolify ausgerollt. Die Einrichtung dort ist abgeschlossen.**
- **Erledigt:**
  - Einrichtungsassistent: Einrichtungscode aus dem Log, erster Admin mit Passwort, zweiter Faktor, Wiederherstellungscodes,
  - Admins legen Nutzer an und geben einen Einladungslink weiter (7 Tage gültig, einmal nutzbar),
  - Login mit E-Mail und Passwort, Sperre nach 10 Fehlversuchen für 15 Minuten,
  - zweiter Faktor per Authenticator-App (TOTP), für Admins Pflicht, sonst freiwillig; jeder Code gilt nur einmal; 10 Wiederherstellungscodes,
  - Konto zurücksetzen durch einen Admin (neuer Link), „Mein Konto“ mit Passwort ändern und zweitem Faktor,
  - Rollen Admin, Prüfer, Mitarbeiter, Zugang deaktivieren, letzter Admin geschützt,
  - Log aller Anmeldungen und Admin-Änderungen mit Prüfkette,
  - Oberfläche auf Deutsch.
- **Aus M2 vorgezogen**, weil M1 sie schon braucht:
  - der Tresor, für die Schlüssel des zweiten Faktors,
  - das nur erweiterbare Log mit Prüfwerten, für die Admin-Änderungen.

  In M2 kommt beim Log nur noch das Protokollieren der MCP-Aufrufe dazu.
- **Sitzungen** liegen in der Datenbank. Sie enden nach 12 Stunden oder nach 2 Stunden ohne Aktivität, außerdem sofort, wenn sich Rolle oder Zugang ändern oder das Konto zurückgesetzt wird.
- **Lokal geprüft:**
  - 50 automatische Tests, darunter der ganze Ablauf über die Schnittstellen, die TOTP-Werte aus dem Standard (RFC 6238) und der Umbau einer 0.2.0-Datenbank,
  - Durchlauf im Browser: Einrichtung, Nutzer anlegen, Einladung annehmen, Login als Mitarbeiter, Login als Admin mit zweitem Faktor, Protokoll.
- **Auf Coolify:**
  - Release 0.3.0 lief (CI und Release grün, Image für amd64 und arm64). Das Update von 0.2.0 hat die Migration 0003 eingespielt, `/health` meldete `ok` mit Version 0.3.0 und Schema-Version 3.
  - Am 13.12.2026 mit 0.4.0 über HTTPS eingerichtet: Einrichtungscode, erster Admin mit zweitem Faktor, Login (siehe M2).
- **Noch offen:**
  - ein Nutzer per Einladung auf der Coolify-Instanz,
  - Wechsel des Hauptschlüssels (das Format ist dafür vorbereitet, die Funktion kommt später),
  - Einladungen und Passwort-Reset per E-Mail, sobald die App E-Mails verschicken kann.

## M2 – Erster Durchstich (L)

- ~~Tresor (AES-256-GCM, Hauptschlüssel als Coolify-Secret)~~ in M1 umgesetzt
- Connector-Schnittstelle und Zugangs-Modul, inklusive einheitlichem Dokument-Format (Text plus Metadaten) und optionaler Fähigkeit „Änderungen seit …“
- GitHub-Connector, nur 👁 Lesen (GitHub App)
- Synchronisierung der Struktur und Einstufung der Repos
- MCP-Endpunkt `/mcp/<id>` mit eigenem OAuth-Server, inklusive Selbst-Registrierung der Clients und Anmeldung mit dem eigenen Konto
- Vorlage „Nur lesen“
- Grund-Log protokolliert jeden MCP-Aufruf (nur erweiterbar und mit Prüfwerten seit M1)

**Testbar, wenn:** Claude und ChatGPT sich verbinden, Issues aus einem freigegebenen Repo lesen, ein 🔴-Repo unsichtbar bleibt und alles im Log steht.

**Warum hier:** Der OAuth-Server für MCP ist das größte technische Risiko, weil sich jeder KI-Client etwas anders verhält. Das Grund-Log kommt sofort, weil ab jetzt echte Daten fließen.

**Stand 13.12.2026: abgeschlossen. Umgesetzt, lokal getestet, als 0.4.0 auf Coolify ausgerollt und mit echtem GitHub und Claude getestet. ChatGPT und ein 🔴-Repo sind noch nicht getestet, das reicht vorerst.**
- **Erledigt (Backend):**
  - Connector-Schnittstelle mit Aktionskatalog (👁 ✏️ ⚡), einheitlichem Dokument-Format und optionalem „Änderungen seit …“,
  - Zugangs-Modul: Zugangsdaten verschlüsselt im Tresor, kurzlebige Tokens werden erneuert, Zugangsfehler setzen die Quelle auf 🔴,
  - GitHub-Connector, nur 👁: Repos auflisten, Code lesen, Issues/PRs lesen (7 Werkzeuge). Einrichtung über das Manifest der GitHub App (nur Leserechte, keine Webhooks) oder mit App-ID und privatem Schlüssel,
  - Synchronisierung stündlich im Worker und per Knopf, zusammen mit der Gesundheitsprüfung: erreichbar, Zugang gültig, installiert, mehr Rechte als vorgesehen, alle Repos statt Auswahl. Neue Repos ⬜, verschwundene werden markiert,
  - Einstufung einzeln oder für mehrere Objekte, jede Änderung im Log,
  - MCPs mit Vorlage „Nur lesen“. Den eigenen MCP eines Admins gibt ein anderer Admin frei, sonst ein Prüfer, sonst mit Markierung,
  - OAuth-Server: Metadaten (RFC 9728, RFC 8414), Selbst-Registrierung, PKCE (S256), Token gilt nur für einen MCP, rotierende Erneuerungs-Tokens (ein zweimal benutztes trennt die Verbindung), Widerruf,
  - MCP-Endpunkt `/mcp/<id>` (Streamable HTTP). 🔴 und ⬜ bleiben unsichtbar: Die Quelle wird gar nicht erst gefragt, die KI erfährt nicht, ob es das Repo gibt,
  - Log: jeder Aufruf mit Person, MCP, Client, Aktion, Objekt, Parametern, Anzahl Ergebnisse, erlaubt oder blockiert (ohne Inhalte), dazu Verbindungen und Trennungen,
  - Ein deaktivierter Mitarbeiter sperrt sofort alle seine MCPs (aus M3 vorgezogen, weil es nichts kostet),
  - **Rechte pro Person auf Objekte** (Mitarbeiter-Ebene, aus M3 vorgezogen am 13.12.2026, weil das UI-Konzept „Datenstadt“ darauf aufbaut): standardmäßig gesperrt, nur 👁 Lesen schaltbar (✏️ kommt mit M3), jede Änderung im Log, eigene Rechte erweitert ein anderer Admin.
- **Erledigt (Oberfläche „Data Town“, nach dem UI-Konzept, Festlegungen in KONZEPT.md, Abschnitt 14):**
  - Aussehen „Linear hell“ für die ganze App (Inter, `#5E6AD2`), vorerst nur hell,
  - Stadtplan: Bürogebäude sind Quellen, Häuser sind Personen. Datenleitungen zeigen die Rechte der gewählten Person, Marker die Ampel, Chips „3 neu“ und aktive Verbindungen,
  - Quellen-Popup: Objekte mit Einstufung (anklickbar), Schalter 👁 pro Person, Zustand mit Prüfungen, „Synchronisieren“, Umbenennen, Entfernen. Suche ab 10 Objekten,
  - Personen-Popup mit den Reitern „Quellen“ (ab 12 Objekten als Anteil „4 von 80“) und „MCPs“ (Adresse kopieren, Freigabe, Sperren, Löschen, Verbindungen trennen, MCP anlegen),
  - „Quelle anbinden“ als gestricheltes Gebäude: GitHub App per Manifest oder mit App-ID und Schlüssel, danach Hinweis zum Installieren,
  - Umschalter „Liste“ (per Tastatur bedienbar), Seiten „Einstufung“ (mehrere auf einmal) und „Bewohner“, Protokoll mit Filter „MCP“ und lesbaren Einträgen,
  - Sichten je Rolle: Prüfer sehen alles ohne Schalter, Mitarbeiter nur ihr Haus, ihre Rechte und ihre MCPs,
  - Zustimmung beim Verbinden `/oauth/freigabe` und Fehlerseite `/oauth/fehler` als Karte. Nach der Anmeldung geht es zur aufgerufenen Seite zurück,
  - Schnittstelle `/api/city` liefert die Stadt in einer Antwort, für Mitarbeiter gefiltert.
- **Lokal geprüft:** 71 automatische Tests, die Oberfläche im Browser mit Demo-Daten in allen drei Rollen. Darunter ein Durchlauf über echtes HTTP mit einem MCP-Client aus dem offiziellen SDK gegen eine nachgebaute GitHub-API: Selbst-Registrierung, Anmeldung, Zustimmung, Lesen, gesperrte Repos, Log.
- **Auf Coolify:** am 13.12.2026 Update von 0.3.0 auf 0.4.0 (CI und Release grün, Image für amd64 und arm64).
  - Unter `https://my.ai-up.town` mit `PUBLIC_URL`. Die Migrationen 0004 und 0005 sind eingespielt, `/health` meldet `ok` mit Version 0.4.0 und Schema-Version 5.
  - Die OAuth-Metadaten nennen durchgehend die Domain.
  - Die Einrichtung ist abgeschlossen. Die Stadt zeigt das Haus des ersten Admins und das gestrichelte Gebäude „Quelle anbinden“.
- **Test mit echtem GitHub und Claude** am 13.12.2026 auf `https://my.ai-up.town`:
  - GitHub App über „Quelle anbinden“ per Manifest angelegt und für das Konto `christian-klng` installiert, Repos synchronisiert,
  - zwei Repos eingestuft (🟢) und dem ersten Admin zum Lesen gegeben (als „selbst vergeben“ markiert, weil es keinen weiteren Admin gibt),
  - MCP mit Vorlage „Nur lesen“ angelegt, ohne zweite Person aktiv und markiert,
  - Claude als eigenen Connector verbunden: Selbst-Registrierung, Anmeldung und Zustimmung über den eigenen OAuth-Server. Die Verbindung erscheint im MCP-Reiter,
  - `github_list_repos` zeigt genau die beiden freigegebenen Repos, `github_list_files` liest den Inhalt eines bei GitHub privaten Repos, `github_list_issues` funktioniert,
  - ein nicht freigegebenes Repo wird mit „Nicht gefunden“ blockiert, ohne GitHub zu fragen.
- **Erkenntnis aus dem Test:** Beim Schalter 👁 sind „verfügbar, aber aus“ (weiß) und „eingeschaltet“ (indigo) leicht zu verwechseln. Beim ersten Versuch war deshalb kein Recht gesetzt. Den Unterschied machen wir später deutlicher.
- **Noch offen (für später):**
  - Test mit ChatGPT,
  - Test mit einem 🔴 gesperrten Repo auf der echten Instanz (lokal automatisch getestet),
  - ~~Schalter 👁 deutlicher machen (siehe oben)~~ in M3 erledigt: „an“ ist jetzt indigo gefüllt mit Haken.

## M3 – Rechtemodell vollständig (M)

- drei Ebenen (global → Mitarbeiter → MCP); die Mitarbeiter-Ebene mit 👁 pro Objekt ist schon in M2
- Aktionskatalog mit Stufen 👁 ✏️ ⚡ (⚡ standardmäßig gesperrt, pro Quelle freischaltbar)
- Vorlagen und Ansicht „effektive Rechte“
- Schreibziele, ✏️ und ⚡ bei GitHub (siehe KONZEPT.md, Abschnitt 8)
- Sperrregeln (Mengen, Schreiblimit, Arbeitszeit)
- Not-Aus (global, pro Quelle, pro Mitarbeiter), Token-Widerruf
- ~~Sperre aller MCPs, sobald ein Nutzer in der App deaktiviert wird~~ in M2 umgesetzt

**Testbar, wenn:** ein MCP Issues anlegen, aber nicht mergen kann, solange ⚡ nicht freigegeben ist, und der Not-Aus sofort greift.

**Stand 13.12.2026: umgesetzt, lokal getestet und als 0.5.0 auf Coolify ausgerollt. Der Test mit echtem GitHub und Claude steht noch aus.** Die Einzelfragen sind vorher bestätigt und in KONZEPT.md eingetragen (Abschnitte 8, 9, 11, 13, 14, 16).
- **Erledigt (Backend):**
  - Migration 0006: Einstellung pro Quelle (Nur lesen, Lesen + Entwürfe, Lesen + Entwürfe + Ausführen) mit wartender ⚡-Freigabe, Schalter ⚡ pro Person und Objekt, Vorlage, Quellenauswahl und Regel-Abweichungen pro MCP, Tabellen für Sperrregeln und Not-Aus,
  - effektive Rechte in einer Funktion für MCP-Endpunkt und Ansicht: pro Objekt 👁 ✏️ ⚡ mit der Ebene, die sperrt (Not-Aus, Einstufung, Quelle, Person, Vorlage, MCP-Quellen). Werkzeuge für ✏️ und ⚡ gibt es nur, wenn die Stufe auf mindestens einem Objekt geht,
  - Ablauf jedes Aufrufs: Token → Not-Aus → Arbeitszeit → Rechte → Schreiblimit und Menge → Connector → Kürzen → Log,
  - GitHub ✏️: Issue anlegen, kommentieren, Branch `data-town/<kurzname>` mit Entwurfs-PR (nur bei geschütztem Standard-Branch), auf Branches pushen (nie auf den Standard-Branch), Issues und PRs bearbeiten, schließen, wieder öffnen,
  - GitHub ⚡: PR mergen, auf den Standard-Branch pushen, Branch löschen, Kommentar löschen,
  - pro Aufruf ein Token nur für das eine Repo und mit genau den nötigen Rechten, Fußzeile „Über Data Town erstellt für ‹Person› · MCP ‹Name›“, im Log Kennung und Art des Geschriebenen, aber kein Inhalt (Titel, Text und Dateien nur mit ihrer Länge),
  - Gesundheitsprüfung vergleicht mit der Einstellung der Quelle, bei fehlenden Rechten ein Link zu den App-Rechten bei GitHub,
  - Vorlagen „Nur lesen“, „Lesen + Entwürfe“, „Lesen + Entwürfe + Ausführen“, „Benutzerdefiniert“. Einschränken sofort, den eigenen MCP erweitern und jedes ⚡ nur mit zweiter Person (bis dahin gilt die alte Vorlage),
  - Sperrregeln global und pro MCP (nur strenger): kürzen auf höchstens X Datensätze mit Hinweis an die KI, Schreiblimit pro Stunde aus dem Log mit Uhrzeit, ab wann es wieder geht, Arbeitszeit in der Zeitzone der Instanz,
  - Not-Aus global, pro Quelle (Werkzeuge weg, Synchronisierung pausiert) und pro Person, geprüft bei jeder Anfrage in der Datenbank. Wahlweise werden alle Verbindungen im Geltungsbereich getrennt. Aufheben nur mit Begründung, die Geschichte bleibt,
  - Schnittstellen: `PUT /api/admin/sources/:id/access` mit Freigabe und Verwerfen, `GET /api/mcps/:id/effective`, `GET|POST /api/admin/emergency` und `POST …/:id/end`, `GET|PUT /api/admin/rules`.
- **Erledigt (Oberfläche):**
  - Schalter 👁 ✏️ ⚡ im Quellen-Popup: „nicht möglich“ gestrichelt mit Grund, „aus“ mit grauem Rahmen, „an“ indigo mit Haken. Höhere Stufen schalten die niedrigeren mit ein,
  - Quellen-Popup: Einstellung der Quelle, wartende ⚡-Freigabe mit „Freigeben“ (nicht für den, der angefragt hat) und „Verwerfen“, „Quelle stoppen“ und „Aufheben“,
  - Personen-Popup: Spalte „Ausführen“, „Alle MCPs stoppen“, pro MCP „Rechte ansehen“ (Ansicht effektive Rechte mit den Werkzeugen, wie die KI sie sieht) und „Zugriff ändern“ (Vorlage, Aktionen bei „Benutzerdefiniert“, Quellen, Regel-Abweichungen), wartende Erweiterung mit Freigabe,
  - „Quelle anbinden“ mit Wahl „Nur lesen“ oder „Lesen + Entwürfe“,
  - roter Knopf „Not-Aus“ in der Navigation (Admins), rotes Band in der ganzen App mit „Aufheben“, graue Datenleitungen, Chips „gestoppt“,
  - Seite „Regeln“: Sperrregeln (Admins bedienen, Prüfer lesen) und die Geschichte des Not-Aus,
  - Protokoll mit lesbaren Einträgen für die neuen Ereignisse.
- **Lokal geprüft:**
  - 86 automatische Tests gegen echtes Postgres, davon 15 neu für M3 über echtes HTTP mit einem MCP-Client aus dem offiziellen SDK gegen eine nachgebaute GitHub-API: Issue anlegen geht, mergen nicht, solange ⚡ nicht freigegeben ist, ⚡ erst nach Freigabe von Quelle und MCP durch eine zweite Person, Not-Aus für Person, Quelle und global greift bei der nächsten Anfrage, Kürzen, Schreiblimit, Arbeitszeit, Log ohne Inhalte,
  - Durchlauf im Browser mit Demo-Daten als Admin und Prüferin: ⚡ anfragen und freigeben, Schalter, „Rechte ansehen“, Vorlage erweitern, Not-Aus für Person und global mit Band, Seite „Regeln“, Protokoll.
- **Auf Coolify:** am 13.12.2026 Update von 0.4.0 auf 0.5.0 (CI und Release grün, Image für amd64 und arm64). `/health` meldet `ok` mit Version 0.5.0 und Schema-Version 6, die neuen Schnittstellen antworten.
- **Noch offen:**
  - Test mit echtem GitHub und Claude: Issue anlegen, Entwurfs-PR, Mergen erst mit ⚡. Dafür braucht die bestehende App bei GitHub Schreibrechte (Link im Quellen-Popup) und die Installation muss sie bestätigen.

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
