# data-town – Umsetzung in Meilensteinen

Stand: 18.12.2026 · Grundlage: [KONZEPT.md](KONZEPT.md)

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
- Kontozuordnung (automatisch über die E-Mail-Adresse, geprüft mit einer echten Anmeldung; der Admin ändert oder entfernt sie)
- Grundregel Postfächer: nur das eigene Postfach, gemeinsame Postfächer gezielt freigeben
- Nextcloud-Connector mit technischem Nutzer und KI-Ablage
- Vererbung der Einstufung, Namens-Vorschläge
- Gesundheitsampel mit allen Prüfungen

**Testbar, wenn:** ein MCP nur das eigene Postfach liest und Entwürfe ablegt, aber nicht senden kann.

**Warum erst hier:** Mail enthält die sensibelsten Daten. Bis dahin ist das Rechtemodell vollständig und getestet.

**Stand 13.12.2026: umgesetzt, lokal getestet und als 0.6.0 auf Coolify ausgerollt. Der Test mit echtem Mailserver (Dovecot) und echter Nextcloud steht noch aus.** Die sieben Einzelfragen (Mail-Zugang, Kontozuordnung, Postfächer, Mail-Aktionen, Nextcloud, Vererbung, Ampel) sind vorher bestätigt und in KONZEPT.md eingetragen (Abschnitte 5, 6, 7, 8, 16).
- **Erledigt (Backend):**
  - Migration 0007: Quellen-Arten `imap` und `nextcloud`, Objekte als Baum (`parent_id`), geerbte Einstufung (`classification_inherited`), persönliche Objekte (`owner_user_id`), Tabelle `source_accounts` für die Kontozuordnung (Person oder gemeinsames Postfach, automatisch oder von Hand, App-Passwort verschlüsselt im Tresor, Prüfstatus),
  - Vererbung: Unterordner erben die Einstufung, bis sie eine eigene bekommen; neue Unterordner erben sofort, auch mit heiklem Namen. Namens-Vorschläge (Gehalt, Bewerbung, Krank, Privat, Personal … → 🔴; Kunden, Kontakte, Bewerber … → 🟡) erscheinen als Hinweis mit „Übernehmen“, lockerer als darüber als Warnung. Rechte gelten nach unten; eine eigene Zeile auf einem Ordner ist eine Ausnahme, auch „kein Recht“, und lässt sich auf „geerbt“ zurücksetzen,
  - Kontozuordnung: Beim Synchronisieren meldet sich Data Town (Master-User) für jede aktive Person ohne Zuordnung mit ihrer E-Mail-Adresse an; klappt es, ist das Postfach zugeordnet (Log `account.linked`, System). Bei App-Passwort pro Person entsteht die Zuordnung, wenn die Person ihr Passwort unter „Mein Konto“ hinterlegt und die Anmeldung klappt. Der Admin ändert den Login, entfernt Zuordnungen (sie entstehen dann nicht neu), legt gemeinsame Postfächer an und widerruft App-Passwörter,
  - persönliches Postfach: gehört der Person, bekommt beim Anlegen 🟡, Rechte darauf nur für sie (sonst 400). Im Quellen-Popup, in der Einstufung und im Sync-Log nur als Anzahl,
  - IMAP-Connector (imapflow, postal-mime): Anmeldung per `AUTHENTICATE PLAIN` mit Postfach als authzid oder in der Dovecot-Form „postfach*master“, oder mit dem App-Passwort der Person. 👁 Postfächer und Ordner auflisten, Mails suchen, Mail lesen (markiert nicht als gelesen), Anhang lesen (Text-Formate als Text, nicht in „Nur lesen“). ✏️ Entwurf speichern (neu oder als Antwort, nur per APPEND in den Entwürfe-Ordner, mit `\Draft` und Fußzeile), markieren, verschieben nur zwischen Ordnern mit ✏️. ⚡ Löschen verschiebt in den Papierkorb, aus dem Papierkorb löscht Data Town nie. **Senden gibt es nicht,**
  - Nextcloud-Connector (WebDAV, OCS): alle Ordner des Kontos (eigene und geteilte, seit 16.12.2026) mit Unterordnern bis 3 Ebenen als Baum, Ordner auflisten, Dateien suchen und lesen, Unterordner mit 🔴 bleiben unsichtbar (auch in Listen und Suche). ✏️ nur in „KI-Ablage/‹Person›/“, die Data Town bei Bedarf anlegt, nie überschreibend („(2)“). Höchstens „Lesen + Entwürfe“,
  - Gesundheitsampel streng wie bei GitHub: Erreichbarkeit, Zertifikat bzw. Verschlüsselung, Zugang, Konten (fehlende oder abgelehnte App-Passwörter), Entwürfe-Ordner bzw. KI-Ablage (bei ✏️), Papierkorb (bei ⚡), Nextcloud-Admin als Konto 🔴 (Schreibrechte bei „Nur lesen“ prüft Nextcloud seit 16.12.2026 nicht mehr), Hinweis zum Master-User,
  - MCP-Endpunkt: Objekte über Pfade auflösen (tiefster bekannter Ordner gilt), zusätzliche Objekte eines Aufrufs mitprüfen (Zielordner beim Verschieben, Ordner der Antwort), Log mit Betreff, Empfängern und Text nur als Länge,
  - Schnittstellen: `POST /api/admin/sources/imap` und `…/nextcloud` (prüfen vor dem Anlegen), `GET /api/admin/sources/:id/accounts`, `PUT|DELETE …/accounts/user/:userId`, `POST …/accounts/shared`, `DELETE …/accounts/shared/:id`, `POST …/accounts/:id/revoke-secret`, `GET /api/my/accounts`, `PUT /api/my/accounts/:sourceId`, `DELETE /api/my/accounts/:sourceId/secret`; Einstufen und Rechte kennen „inherit“.
- **Erledigt (Oberfläche):**
  - „Quelle anbinden“ mit Wahl GitHub, Mail (Server, TLS oder STARTTLS, Master-User oder App-Passwort pro Person) und Nextcloud (Adresse, technischer Nutzer, App-Passwort),
  - Quellen-Popup: Objekte als Baum mit Einrückung, geerbte Einstufung mit gestricheltem Ring, „Geerbt“ im Einstufungsmenü, Vorschlag als roter Chip zum Übernehmen, Warnung „lockerer als darüber“, geerbte Rechte heller, Pfeil „wieder erben“ bei Ausnahmen. Persönliche Postfächer erscheinen nur mit gewählter Person (nur ihr eigenes), sonst als Anzahl. Block „Postfächer“ mit Zuordnung, Herkunft, Passwort-Status und Aktionen,
  - Einstellung der Quelle nur bis zur höchsten Stufe des Connectors (Nextcloud ohne ⚡), Symbole für Mail und Nextcloud,
  - Einstufung: persönliche Postfächer nur als Anzahl, „geerbt“, Vorschläge, Arten Postfach, Ordner, KI-Ablage,
  - „Mein Konto“: Karte „Postfach“ mit Zuordnung; bei App-Passwort pro Person hinterlegen, prüfen, ersetzen und löschen,
  - Protokoll mit lesbaren Einträgen für Kontozuordnung und App-Passwörter, Vererbung und Ausnahmen.
- **Lokal geprüft:**
  - 105 automatische Tests gegen echtes Postgres, davon 19 neu für M4 über echtes HTTP mit einem MCP-Client aus dem offiziellen SDK, dem echten IMAP-Client gegen einen nachgebauten IMAP-Server (`test/fake-imap.ts`) und gegen eine nachgebaute Nextcloud (`test/fake-nextcloud.ts`): automatische Zuordnung über die E-Mail-Adresse, MCP liest nur das eigene Postfach (fremdes Postfach, 🔴-Ordner und nicht freigegebenes gemeinsames Postfach „Nicht gefunden“, am Server nicht geöffnet), Entwurf als Antwort landet nur im Entwürfe-Ordner (einziger schreibender Befehl am Server: APPEND), kein Werkzeug zum Senden, Verschieben nie nach 🔴, ⚡ Löschen erst nach Freigabe von Quelle und MCP durch eine zweite Person und nur in den Papierkorb, Ausnahme und „wieder erben“, neue Unterordner erben, App-Passwort pro Person mit Prüfung und Widerruf, Nextcloud liest nichts unter 🔴 und Fremdes, schreibt nur nach „KI-Ablage/‹Person›/“ mit „(2)“, rote Ampel bei Admin-Nutzer und Schreibrecht unter „Nur lesen“, Log ohne Inhalte und Passwörter,
  - `npm run typecheck` und `npx vite build` ohne Fehler,
  - Durchlauf im Browser mit Demo-Daten in eigener Datenbank `data_town_m4` (nachgebauter Mailserver und Nextcloud): Baum mit Vererbung, Vorschlag übernehmen, Ausnahme mit Zurück-Pfeil, Postfächer-Block, Assistent für Mail, Nextcloud mit KI-Ablage, App-Passwort unter „Mein Konto“.
- **Auf Coolify:** am 13.12.2026 zusammen mit M5 Update von 0.5.0 auf 0.6.0, erfolgreich (CI und Release grün).
- **Noch offen:**
  - Test mit echtem Dovecot und echter Nextcloud (Profil `testenv` in `dev/docker-compose.yml`). Dafür fehlt in der Dovecot-Konfiguration noch der Master-User; danach mit Claude: eigenes Postfach lesen, Antwort als Entwurf, nichts senden,
  - Admins und Prüfer bekommen über `/api/city` die Namen persönlicher Ordner, weil der Admin darauf Ausnahmen setzt; die Oberfläche zeigt sie nur mit gewählter Person. Ob Prüfer sie überhaupt sehen sollen, klärt M6,
  - unverschlüsselte Verbindung (nur lokale Testserver) gibt es nur über die Schnittstelle, nicht im Assistenten,
  - Senden (SMTP) und ⚡ bei Nextcloud kommen später.

## M5 – Regeln und Benachrichtigungen (M)

- Alarmregeln im Worker
- E-Mail über den SMTP-Server des Kunden, mit Test-Mail-Funktion
- SMS über eine Anbieter-Schnittstelle, mit Rückfall auf E-Mail
- Aufgabenliste
- Standardwerte aus dem Konzept

**Testbar, wenn:** eine Alarmregel ausgelöst wird, eine Mail rausgeht, der MCP gesperrt wird und eine Aufgabe entsteht.

**Stand 13.12.2026: umgesetzt, lokal getestet und als 0.6.0 auf Coolify ausgerollt. Der Test mit einem echten Mailserver des Kunden und einem echten seven.io-Konto steht noch aus.** Die acht Einzelfragen (Auswertung, die vier Regeln, Sperren und Wiedereinschalten, Einstellen, Empfänger und Inhalt, E-Mail-Versand, SMS, Aufgabenliste) sind vorher bestätigt und in KONZEPT.md eingetragen (Abschnitte 4, 9, 14, 16).
- **Erledigt (Backend):**
  - Migration 0008: `notification_settings` (eine Zeile, SMTP-Passwort und SMS-Schlüssel verschlüsselt im Tresor), `alarm_rules` mit den Standardwerten, Abweichungen pro MCP (`mcps.alarm_overrides`) und Vermerk der automatischen Sperre, `alarms`, `tasks` (höchstens eine offene pro Regel und Betroffenem), `outbox`, `users.phone`, `sources.alarm_health`,
  - Auswertung im Worker jede Minute aus dem Protokoll, mit Sperre gegen doppelte Läufe (Advisory Lock). Vier Regeln, alle an: ungewöhnlich viele Abfragen (mehr als 5× Durchschnitt der Stunden mit Aktivität aus 14 Tagen und mindestens 100 pro Stunde), viele Abfragen auf 🟡 (mehr als 100 pro Stunde, eigenes Postfach ausgenommen), fehlgeschlagene Logins (5 in 15 Minuten, sperrt alle aktiven MCPs der Person), Quelle auf 🔴 (mit Entwarnung). Höchstens ein Alarm pro Regel und Betroffenem in 24 Stunden; jeder Alarm steht als Systemeintrag im Protokoll,
  - automatische Sperre über das bestehende „Sperren“ mit Vermerk der Regel, ohne Tokens zu widerrufen, nie Not-Aus. Jede Sperre legt eine Aufgabe an. Wieder einschalten nur durch Admins mit Begründung und nach den Freigaberegeln (eigener MCP und ⚡ mit zweiter Person),
  - Postausgang mit drei Versuchen (sofort, +1, +5 Minuten), Text nach dem Versand gelöscht, nach 30 Tagen aufgeräumt. E-Mail über den SMTP-Server des Kunden (nodemailer, TLS oder STARTTLS, Prüfung vor dem Speichern, Test-Mail nur an die eigene Adresse). SMS über seven.io mit Guthaben-Prüfung beim Speichern, Test-SMS an die eigene Nummer, Rückfall auf E-Mail (kein Konto, keine Nummer, nach drei Fehlversuchen, über 20 SMS am Tag), ohne doppelte Mail,
  - ohne E-Mail-Versand sperrt und meldet die Regel trotzdem, das Protokoll vermerkt „nicht gesendet: kein E-Mail-Versand eingerichtet“,
  - Nachrichten an alle aktiven Admins und eine freiwillige Sammeladresse, Sperrhinweis an die betroffene Person; nie Inhalte, Objektnamen oder Parameter, SMS ohne Personennamen,
  - Schnittstellen: `GET /api/admin/notifications`, `PUT|DELETE …/notifications/email`, `POST …/email/test`, `PUT|DELETE …/notifications/sms`, `POST …/sms/test`, `PUT …/notifications/collect`, `GET /api/admin/alarm-rules`, `PUT …/alarm-rules/:rule`, `GET /api/admin/tasks`, `POST …/tasks/:id/done`, `POST …/tasks/:id/enable-mcps`, `PUT /api/account/phone`, `POST /api/admin/users/:id/send-link`; `PATCH /api/admin/mcps/:id` kennt `alarmOverrides` und `reason`; `/api/audit` filtert nach Betroffenem und Zeitraum.
- **Erledigt (Oberfläche):**
  - Seite „Regeln“: Blöcke „Alarmregeln“ (an/aus, Werte, Aktionen, Abweichungen pro MCP) und „Benachrichtigungen“ (E-Mail-Versand, Sammeladresse, SMS), gelber Hinweis ohne E-Mail-Versand; Prüfer lesen,
  - neue Seite „Aufgaben“ mit Zahl der offenen in der Navigation, Filter offen/alle, „MCP wieder einschalten“ mit Begründung, „Erledigen“ mit Notiz, Links zur Person oder Quelle und ins gefilterte Protokoll,
  - Personen-Popup: „gesperrt (Regel …)“, Wiedereinschalten mit Begründung, Alarm-Abweichungen unter „Zugriff ändern“; Chip „gesperrt“ am Haus; „Rechte ansehen“ zeigt die Alarme,
  - „Mein Konto“: Handynummer für Alarme (nur Admins), Nutzer: „Per E-Mail senden“ für Einladungs- und Rücksetz-Links, Einrichtungsassistent: übersprungbarer Schritt „E-Mail-Versand“,
  - Protokoll mit lesbaren Einträgen für Alarme, Entwarnungen, Aufgaben, Benachrichtigungen und Regeländerungen.
- **Lokal geprüft:**
  - 125 automatische Tests gegen echtes Postgres, davon 20 neu für M5 über echtes HTTP, mit dem Test-Mailserver Mailpit (in `dev/docker-compose.yml` und in der CI) und einem nachgebauten seven.io (`test/fake-sms.ts`): Standardwerte, Prüfung vor dem Speichern, Test-Mail, Alarm ohne E-Mail-Versand, **5 Fehlanmeldungen → Alarm-Mail an beide Admins und die Sammeladresse, Sperrhinweis an die Person, MCP gesperrt, Aufgabe angelegt, verbundener MCP-Client abgewiesen ohne Token-Widerruf**, keine Wiederholung in 24 Stunden, Wiedereinschalten nur mit Begründung, Erledigen nur mit Notiz, 🟡-Regel ohne eigenes Postfach, Abweichung pro MCP („aus“, eigene Schwelle), SMS mit Rückfall auf E-Mail, Kostenbremse, Entwarnung, Einladungslink per E-Mail, Log ohne Passwörter und Schlüssel,
  - `npm run typecheck`, `npm run build` und `npm audit` ohne Fehler,
  - Durchlauf im Browser mit echtem Web-Prozess und Worker gegen eigene Datenbank `data_town_m5` und Mailpit: Test-Mail über die Regeln-Seite, 5 Fehlanmeldungen, nach dem nächsten Minutentakt Alarm-Mails und Sperrhinweis in Mailpit, Chip „gesperrt“ am Haus, Aufgabe mit Zähler, MCP über die Aufgabe wieder eingeschaltet, Aufgabe erledigt, gefiltertes Protokoll.
- **Auf Coolify:** am 13.12.2026 Update von 0.5.0 auf 0.6.0, erfolgreich (CI und Release grün, Migrationen 0007 und 0008).
- **Noch offen:**
  - Test mit echtem SMTP-Server (TLS/STARTTLS mit echtem Zertifikat) und echtem seven.io-Konto. Die Abfrage des Guthabens (`GET /api/balance`) ist nach der Beschreibung des Anbieters gebaut, die Doku-Seite war nicht erreichbar,
  - unverschlüsselter SMTP (nur lokale Testserver) gibt es nur über die Schnittstelle, nicht in der Oberfläche.

## M6 – Mitbestimmung und Transparenz (M)

- ~~Pseudonymisierte Auswertungen~~ und ~~Klarnamen nur mit Begründung und Zustimmung eines Prüfers~~: neu zugeschnitten am 13.12.2026. Gemeint ist die Anonymisierung personenbezogener Daten Dritter in den Quellen, pro Quelle schaltbar (siehe M8). Zurückgestellt, bis die Oberfläche dafür entworfen ist.
- Prüfer-Ansicht
- „Meine MCPs“ mit eigenem Log für Mitarbeiter
- Löschfrist (Monatsabschnitte), Export

**Testbar, wenn:** Betriebsrat und DSB die App ansehen können.

**Stand 14.12.2026: umgesetzt, lokal getestet und zusammen mit M7 als 0.7.0 auf Coolify ausgerollt.** Die Einzelfragen (Prüfer-Ansicht, „Meine MCPs“ und eigenes Log, Löschfrist, Export) sind vorher bestätigt und in KONZEPT.md eingetragen (Abschnitte 3, 9, 10, 13, 14, 16). Die Anonymisierung ist zurückgestellt (M8).
- **Erledigt (Backend):**
  - Migration 0009: Das Protokoll ist nach Monaten (UTC) aufgeteilt. Bestehende Einträge werden beim Update unverändert übernommen, Nummern und Prüfkette laufen weiter. Änderungs-, Lösch- und Leer-Sperre gelten für die Gesamttabelle und jeden Monatsabschnitt. Neue Abschnitte legt jeder Eintrag bei Bedarf selbst an, der Worker hält drei Monate im Voraus bereit. Dazu `audit_retention` (eine Zeile) und die Funktion `audit_log_drop_month`. Sie entfernt einen Monat nur, wenn die Frist abgelaufen ist und der Vermerk dazu im Protokoll steht. Der Zweck „reviewer“ kommt für den Postausgang dazu,
  - Löschfrist 31 bis 730 Tage, Standard 90. Der Worker läuft stündlich und löscht nachts (2 bis 4 Uhr Ortszeit) ganze Monate, sobald ihr letzter Tag länger als die Frist zurückliegt. Vorher schreibt er den Vermerk „Monat nach Löschfrist gelöscht“ mit Anzahl und letztem Prüfwert. Mitgelöscht werden Alarme, erledigte Aufgaben und beendete Not-Aus-Einträge, die älter als die Frist sind. Die Prüfung der Kette beginnt beim ersten verbliebenen Eintrag, verankert am Vermerk. Ein Monat, der ohne Vermerk fehlt, fällt als Bruch auf,
  - Änderung der Frist: Ein Admin schlägt vor (mit freiwilliger Begründung), ein Prüfer stimmt zu oder lehnt ab. Gibt es keinen aktiven Prüfer, gilt die Änderung sofort und ist sichtbar als „ohne Prüfer“ markiert,
  - Mails an Prüfer (KONZEPT.md, Abschnitt 9): „Wartet auf Ihre Freigabe“, wenn eine Freigabe nur noch ein Prüfer geben kann (eigener MCP oder ⚡ der einzigen Admin, Löschfrist), und „Freigabe ohne zweite Person“, wenn etwas ohne zweite Person durchging (MCP, Recht für sich selbst, ⚡). Nie Objektnamen, Inhalte oder Parameter. Jede Benachrichtigung steht als Systemeintrag im Protokoll,
  - „Mein Protokoll“ (`GET /api/my/audit`, alle Rollen): eigene Anmeldungen, Verbindungen und Aufrufe der eigenen MCPs mit Parametern (auch gelöschter MCPs), Änderungen an Konto und Rechten mit dem Namen des Admins, Alarme, Sperren, globaler Not-Aus. Nichts über andere Personen und keine internen Systemeinträge. Filter nach Art, MCP und Zeitraum,
  - Export als CSV (Semikolon, UTF-8 mit BOM für Excel, Zeit in der Zeitzone der Instanz, Formeln entschärft) und als JSON mit Prüfwerten, die sich außerhalb nachrechnen lassen. Gestreamt, Stand zum Zeitpunkt des Klicks. Jeder Export steht im Protokoll (wer, welcher Filter, wie viele Einträge). Ganzes Protokoll für Admins und Prüfer (`GET /api/audit/export`), eigenes für alle (`GET /api/my/audit/export`),
  - Prüfbericht (`GET /api/report`, Admins und Prüfer): Stand mit Prüfkette und Löschfrist, Quellen, Einstufung, Rechte als Anteil pro Person und Quelle, MCPs mit Vorlage und Freigabe, Sperr- und Alarmregeln mit Abweichungen pro MCP, besondere Vorgänge (ohne zweite Person, ⚡, Not-Aus, automatische Sperren, Löschfrist),
  - Prüfer sehen in persönlichen Postfächern keine Ordnernamen: Stadtplan, Objekte und effektive Rechte zeigen am Postfach nur „N Ordner, M Ausnahmen (k× 🔴)“,
  - weitere Schnittstellen: `GET /api/retention`, `PUT /api/admin/retention`, `POST /api/admin/retention/approve|discard`.
- **Erledigt (Oberfläche):**
  - neue Seite „Prüfbericht“ für Admins und Prüfer, druckbar (Drucken → PDF, Navigation ausgeblendet),
  - neue Seite „Mein Protokoll“: für Mitarbeiter in der Navigation, für Admins und Prüfer über das Kontomenü und „Mein Konto“. Am eigenen MCP im Personen-Popup führt „Protokoll“ direkt zum gefilterten Protokoll,
  - Protokoll: Knopf „Exportieren“ (CSV oder JSON) mit dem aktuellen Filter, Prüfkette mit „ab …, davor nach Löschfrist gelöscht“,
  - Seite „Regeln“: Block „Löschfrist“ mit Vorschlag, Zustimmen, Ablehnen und Verwerfen,
  - die lesbaren Texte des Protokolls liegen jetzt in `src/shared/audit-text.ts` und gelten für Oberfläche und Export gleich.
- **Lokal geprüft:**
  - 143 automatische Tests gegen echtes Postgres, davon 18 neu für M6 (`test/m6-transparency.test.ts`): Update eines bestehenden Logs auf Monatsabschnitte mit durchlaufender Kette, Lösch-Sperre je Abschnitt, Löschung nach Frist mit Vermerk und Prüfung danach, Ablehnung der Datenbank-Funktion vor Fristablauf und ohne Vermerk, Lücke ohne Vermerk fällt auf, Frist vorschlagen, zustimmen, ablehnen, ohne Prüfer, Mails an Prüfer über Mailpit (ohne Objektnamen, keine Mail bei zweitem Admin), „Mein Protokoll“ ohne Einträge anderer Personen, eigenes Protokoll der Admin ohne Aufrufe fremder MCPs, CSV mit BOM, Semikolon und entschärften Formeln, JSON mit nachgerechneter Kette, Prüfbericht, keine Ordnernamen für Prüfer,
  - `npm run typecheck`, `npm run build` und `npm audit` ohne Fehler,
  - Durchlauf im Browser mit echtem Web-Prozess gegen eigene Datenbank `data_town_m6` als Prüferin (Prüfbericht, Postfach ohne Ordnernamen, effektive Rechte mit Hinweis, Export-Menü, Zustimmung zur Löschfrist, „Mein Protokoll“ über das Kontomenü), als Mitarbeiter (nur Stadtplan und „Mein Protokoll“, Sprung vom MCP ins gefilterte Protokoll, nichts von anderen, Export) und als Admin (Löschfrist vorschlagen, „Mein Protokoll“ über „Mein Konto“, Ordnernamen sichtbar). Der Worker hat beim Start zwei alte Demo-Monate mit Vermerk gelöscht.
- **Auf Coolify:** am 14.12.2026 zusammen mit M7 Update von 0.6.0 auf 0.7.0, erfolgreich (Migration 0009, siehe M7).
- **Noch offen:**
  - Der Druck des Prüfberichts ist nur über die Druck-Stile gebaut, nicht in der Druckvorschau geprüft,
  - Einträge im Protokoll selbst (z.B. „Recht geändert“, „Werkzeug-Aufruf“ mit Parametern) können weiterhin Namen von Ordnern in persönlichen Postfächern enthalten. Prüfer sehen sie dort. Ausgeblendet sind sie nur in Stadtplan, Objekten und effektiven Rechten,
  - Migration 0009 baut die Protokoll-Tabelle beim Update einmal um. Bei sehr großen Protokollen dauert das Update entsprechend länger.

## M7 – Betrieb und Pilot (M)

- Hinweis „Update verfügbar“
- Backup vor jeder Migration, Rollback-Test
- Betreiber-Sicht (nur Gesundheit und Version)
- Einrichtungsanleitung inklusive Voraussetzungen (z.B. Nextcloud-Admin)

**Testbar, wenn:** ein Pilotkunde selbst eine Instanz aufsetzt.

**Stand 14.12.2026: umgesetzt, lokal getestet und als 0.7.0 auf Coolify ausgerollt.** Offen ist der Durchlauf der Anleitung auf einer neuen Coolify-Ressource und danach mit einem Pilotkunden. Die fünf Einzelfragen (Backup vor Migrationen, Rollback und Wiederherstellung, „Update verfügbar“, Betreiber-Sicht, Einrichtungsanleitung) sind vorher bestätigt und in KONZEPT.md eingetragen (Abschnitt 12).
- **Erledigt (Backend):**
  - Backup vor Migrationen (`src/ops/backup.ts`, `src/ops/pgtools.ts`):
    - `pg_dump` im Custom-Format, nur wenn Migrationen ausstehen und die Datenbank nicht leer ist, innerhalb der Migrationssperre (`migrate()` hat dafür die Haken `onLocked` und `beforeApply`),
    - Prüfung der fertigen Datei (enthaltene Schema-Version), erst dann umbenannt. Ohne Backup keine Migration,
    - die letzten 5 je Art bleiben,
    - die Verbindung geht über `PG*`-Variablen, Daten über stdin/stdout, so steht das Passwort nie in der Prozessliste.
  - Rollback und Wiederherstellung mit `DATA_TOWN_RESTORE`:
    - Name prüfen (ohne Pfad), Schema-Version des Backups prüfen (nicht neuer als die App),
    - aktuellen Stand als `…_vor-wiederherstellung_…` sichern,
    - Backup in ein neues Schema `public` einspielen, das alte erst bei Erfolg löschen. Schlägt es fehl, bleibt die Datenbank unverändert,
    - Vermerk in `restore_history` (Datei und Prüfsumme, deshalb kein zweites Einspielen) und Log-Eintrag `system.restore`,
    - danach normale Migrationen. Ist die Datenbank zu neu, nennt die Fehlermeldung Ablauf und vorhandene Backups.
  - Migration 0010 (`0009` ist für M6 reserviert): `update_check` (eine Zeile) und `restore_history`.
  - „Update verfügbar“ (`src/ops/updates.ts`):
    - Der Worker fragt stündlich nach, ob die letzte Abfrage älter als 24 Stunden ist, dann `releases/latest` ohne Kennung (nur `accept` und `user-agent: data-town`),
    - nur X.Y.Z zählt, ein Fehler lässt das letzte Ergebnis stehen,
    - `UPDATE_CHECK=false` schaltet ab,
    - `/api/status` liefert `update` nur angemeldeten Admins, mit `managed` aus `DATA_TOWN_MANAGED`.
  - Betreiber-Sicht als Rolle `operator` (`src/operator/operator.ts`):
    - ohne Datenbank, fragt jede Minute `/health` der Instanzen aus `OPERATOR_INSTANCES` ab und täglich GitHub nach der neuesten Version,
    - Seite und `/api/instances` nur mit Passwort (Basic Auth, Vergleich in konstanter Zeit), eigenes `/health` ohne Passwort,
    - Seite ohne JavaScript, mit strenger CSP und maskierten Namen.
  - Konfiguration: `BACKUP_DIR` (im Image `/backups`), `PG_BIN_DIR`, `DATA_TOWN_RESTORE`, `UPDATE_CHECK`, `DATA_TOWN_MANAGED`. Leere Werte aus der Vorlage zählen wie nicht gesetzt.
- **Erledigt (Oberfläche):** Punkt am Konto und im Konto-Menü „Update verfügbar: X.Y.Z“ mit Satz je Betriebsart und Link „Was ist neu?“, nur für Admins. Im Protokoll heißt der Eintrag „Backup eingespielt“, mit Datei und vorherigem Stand.
- **Erledigt (Auslieferung):**
  - Image mit `postgresql18-client` und `/backups` (gehört `node`, 0700). Backups sind 0600.
  - `deploy/docker-compose.yml`:
    - Volume `data-town-backups` für web und worker, im Postgres-Container nur lesend für den Notweg,
    - neue Variablen.
  - `deploy/operator/docker-compose.yml` mit `SERVICE_PASSWORD_64_OPERATOR`.
  - Release-Workflow:
    - legt nach dem Image-Push ein GitHub-Release an, Notes aus dem annotierten Tag, sonst automatisch,
    - `contents: write` nur im Publish-Job.
  - CI installiert `postgresql-client-18` für die Backup-Tests.
- **Erledigt (Anleitung):** `deploy/EINRICHTUNG.md`, verlinkt aus der README:
  - Vorbereitungsliste mit „wer macht was“ pro Quelle (Nextcloud-Admin, Mail-Admin, GitHub-Owner),
  - Coolify, Hauptschlüssel, Backups, Ersteinrichtung, Quellen, KI-Client,
  - Update, Rollback, Notweg, Überwachung,
  - häufige Fehler,
  - Abschnitt für betreute Instanzen.
- **Lokal geprüft:**
  - Nach dem Zusammenführen mit M6 163 automatische Tests gegen echtes Postgres (Schema-Version 10, der echte Rollback-Test läuft damit über das in Monatsabschnitte geteilte Protokoll), davon 20 neu für M7 mit echtem `pg_dump` und `pg_restore` 18. Lokal laufen sie über `docker exec` im Dev-Container, in der CI über den installierten Client. Die Tests prüfen:
    - Backup nur bei ausstehenden Migrationen, keine Migration ohne Backup und keine halbe Datei, Aufbewahrung.
    - **Echter Rollback:** alte Version mit Daten, Update mit echter Migration 0010, neue Daten, die alte Version startet nicht und nennt das Backup. Mit `DATA_TOWN_RESTORE` ist der alte Stand zurück, die neuen Daten fehlen, die Prüfkette ist intakt. Die Sicherung des vorherigen Stands enthält die neuen Daten. Ein zweiter Start bewirkt nichts, ein erneutes Update klappt.
    - Wiederherstellung ohne Versionswechsel, zu neues Backup abgelehnt, Pfade abgelehnt.
    - Scheitern beim Einspielen und beschädigte Datei lassen die Datenbank unverändert.
    - Update-Abfrage höchstens täglich, ohne Kennung, nur für Admins.
    - Betreiber-Sicht mit Passwort, Zuständen und Maskierung.
  - `npm run typecheck`, `npm run build`, `npm audit` ohne Fehler, Image gebaut (`pg_dump` 18.7).
  - **Anleitung auf frischer Instanz** mit `deploy/docker-compose.yml`, so wie Coolify sie startet, auf leeren Volumes:
    - Start ohne Backup, `/health` `ok` mit Schema 10,
    - Einrichtungscode aus dem Log, Einrichtung im Browser bis zum zweiten Faktor (E-Mail übersprungen),
    - Hinweis „Update verfügbar“ am Konto,
    - Update auf ein Probe-Image 0.7.1 mit zusätzlicher Migration: genau ein Backup, Schema 11,
    - Rückkehr auf 0.7.0 ohne Variable verweigert, mit Liste der Backups,
    - mit `DATA_TOWN_RESTORE` eingespielt: Der Worker hatte die Sperre, web erkannte „schon eingespielt“. Die Daten von nach dem Update sind weg, das Protokoll zeigt „Backup eingespielt“, die Prüfkette ist intakt, die Anmeldung blieb bestehen.
  - **Update vom echten 0.6.0 (ghcr.io) auf 0.7.0** mit Backup `…_vor-0.7.0_schema-8.dump`, danach **Notweg** auf 0.6.0 wörtlich nach Anleitung im Postgres-Container: `/health` wieder 0.6.0 mit Schema 8, Daten von vor dem Update.
  - Betreiber-Sicht als Container gegen die lokale Instanz: 401 ohne Passwort, Tabelle mit „ok“ und „nicht erreichbar“.
- **Release 0.7.0** am 14.12.2026 (CI und Release grün, Image für amd64 und arm64 mit `pg_dump` 18.7). Der Release-Workflow hat das erste GitHub-Release angelegt, Notes aus dem annotierten Tag. `releases/latest` meldet `v0.7.0`, die Update-Abfrage findet es also.
- **Auf Coolify:** am 14.12.2026 Update von 0.6.0 auf 0.7.0 mit der neuen Vorlage (Volume `data-town-backups`), erfolgreich. Migrationen 0009 und 0010, `/health` unter `https://my.ai-up.town` meldet `ok` mit Version 0.7.0 und Schema-Version 10.
- **Release 0.7.1** am 14.12.2026, nur Oberfläche: Logo und Favicon von ai up, Akzentfarbe Orange `#E94100` statt Indigo (App, Stadtplan, Betreiber-Sicht), globaler Not-Aus als Eintrag ganz unten im Konto-Menü statt Knopf in der Navigation (KONZEPT.md, Abschnitte 11 und 14). Keine Migration. CI und Release grün, `releases/latest` meldet `v0.7.1`.
- **Auf Coolify:** am 14.12.2026 Update von 0.7.0 auf 0.7.1, erfolgreich.
- **Noch offen:**
  - Anleitung auf einer neuen Coolify-Ressource nachvollziehen. Dabei die Angaben zur Oberfläche von Coolify prüfen (Docker Compose Empty, Domain am Dienst web, Backups am Dienst postgres, Notifications „Container Status Changes“), danach mit einem Pilotkunden.
  - Betreiber-Sicht auf deinem Coolify anlegen.

## M7a – MCP-Spezifikation 2026-07-28 und SDK v2 (M)

**Stand 14.12.2026: Schritte 0 bis 5 umgesetzt, lokal getestet und als 0.7.2 veröffentlicht (statt 0.8.0).** 182 Tests grün in beiden Epochen (`npm test` mit 2026-07-28, `npm run test:legacy` mit 2025-11-25). Typecheck, Build und `npm audit` sind sauber. Die Client-Dokumente von ChatGPT (`https://chatgpt.com/oauth/client.json`) und Claude Code wurden über den echten Abruf mit SSRF-Schutz geladen und bestehen die Prüfung. Offen: Blick auf die Zustimmungsseite im Browser, Schritt 6 (Test mit echtem Claude und ChatGPT auf Coolify, dort vorher `PUBLIC_URL` prüfen). Abweichungen vom Plan:
- `server/discover` und der Fehler -32022 nennen nur `2026-07-28` als unterstützte Version, denn 2025-11-25 läuft weiter über `initialize`. So macht es das SDK.
- Unbekannte Werkzeuge beantwortet v2 mit dem Protokollfehler -32602 statt mit einem Ergebnis mit `isError`. Das entspricht der Spezifikation (Test in m3 angepasst).
- Der Name eines CIMD-Clients wird als „Name (Domain)“ gespeichert. So steht die Domain auch im Log und in der Liste der Verbindungen.
- Ist das Dokument abgelaufen und nicht mehr abrufbar, gibt es keine neue Anmeldung. Bestehende Verbindungen erneuern ihre Tokens aber weiter. Trennen geht über die Oberfläche oder den Not-Aus.

Anlass: Die MCP-Spezifikation 2026-07-28 macht das Protokoll zustandslos (kein `initialize`, keine Sitzung, Version und Fähigkeiten in jeder Anfrage) und erklärt die Selbst-Registrierung zugunsten von CIMD für veraltet. Das SDK v1 (`@modelcontextprotocol/sdk`) bekommt 2026-07-28 nie. Updates hat es nur bis mindestens 27.01.2027 zugesagt. Heute bricht nichts: Neuere Clients fallen bei älteren Servern auf 2025 zurück. Entscheidungen in KONZEPT.md, Abschnitt 13 (bestätigt am 14.12.2026). Ziel: Release 0.8.0 vor dem 27.01.2027.

- **0 Messen** (klein, auch vorab als 0.7.2 möglich): In `src/web/routes/mcp.ts` pro MCP-Anfrage `MCP-Protocol-Version`, `method` und bei `initialize` den `clientInfo` ins Betriebslog schreiben, nicht ins Protokoll. Danach Claude und ChatGPT verbinden. So wissen wir, welche Version sie heute sprechen.
- **1 SDK v2:** `@modelcontextprotocol/server` und `@modelcontextprotocol/node` in 2.5.x, exakt gepinnt. `@modelcontextprotocol/client` nur für die Tests. `@modelcontextprotocol/sdk` entfernen. Vorher den Codemod als Vorschau laufen lassen (`npx @modelcontextprotocol/codemod v1-to-v2 . --dry-run`).
  - `src/mcp/server.ts`: Imports umstellen, `inputSchema: z.object(allowed.tool.inputSchema)`, denn reine Shapes sind in v2 veraltet. `ZodRawShape` in `src/connectors/types.ts` bleibt.
- **2 Endpunkt** `src/web/routes/mcp.ts`:
  - `createMcpHandler(factory, { legacy: "stateless", responseMode: "json" })` einmal beim Start anlegen, mit `toNodeHandler` aus `@modelcontextprotocol/node` einhängen. Damit laufen 2025 und 2026 am selben Endpunkt.
  - Die eigene Token-Prüfung bleibt davor (401 mit `resource_metadata` wie bisher). Grant, MCP und Person gehen als `authInfo` an die asynchrone Fabrik, die wie bisher `buildMcpServer` aufruft.
  - GET und DELETE bleiben 405. CORS: `allow-headers` um `mcp-method` und `mcp-name` ergänzen (Inspector im Browser).
- **3 Kennzeichnungen:**
  - `tools/list` und `server/discover` ausdrücklich mit `cacheScope: "private"` und `ttlMs: 0` (SDK-Standard, trotzdem explizit setzen). Die Werkzeuge hängen vom Token ab, Rechte und Not-Aus sollen sofort sichtbar sein.
  - Die feste Reihenfolge der Werkzeuge (Quellen nach Name) bleibt.
- **4 CIMD** (`src/oauth/` mit neuer Datei für den Abruf, `src/web/routes/oauth.ts`, `ui/src/pages/ConsentPage.tsx`, Migration 0011):
  - Metadaten: `client_id_metadata_document_supported: true`. `none` steht schon in `token_endpoint_auth_methods_supported`.
  - Beginnt die `client_id` bei `/oauth/authorize` oder `/oauth/token` mit `https://`, das Dokument laden statt eine registrierte Zeile zu suchen. Prüfungen:
    - `client_id` im Dokument gleich der Adresse, HTTPS mit Pfad,
    - Name auflösen, private, Loopback- und Link-Local-Adressen ablehnen, an die geprüfte IP verbinden,
    - keine Weiterleitungen, Zeitlimit 5 s, höchstens 64 KB,
    - gültiges JSON mit `client_id`, `client_name` und `redirect_uris`,
    - `redirect_uri` exakt enthalten (Loopback-Regel wie heute), nur öffentliche Clients (`none`).
  - Zwischenspeicher nach `Cache-Control`, höchstens 24 h. Ein CIMD-Client ist eine Zeile in `oauth_clients` mit Art `cimd` und Abrufzeit (Migration 0011), damit Grants und Codes wie bisher darauf verweisen.
  - Zustimmungsseite: Domain des Clients groß (z.B. „chatgpt.com“), der selbst gewählte Name klein. Warnhinweis, wenn nur localhost-Adressen als Rückleitung angegeben sind.
  - Die Selbst-Registrierung bleibt unverändert. Ein mitgeschicktes `application_type` wird angenommen und ignoriert.
- **5 Tests:**
  - `test/mcp-client.ts` auf den v2-Client umstellen. Die bestehenden MCP-Tests laufen in beiden Epochen: 2025 über den Standard-Client, 2026 über `versionNegotiation: { mode: { pin: "2026-07-28" } }`.
  - Neu für das Protokoll:
    - `server/discover`,
    - unbekannte Version ergibt `-32022` mit Liste,
    - `Mcp-Name` ungleich Inhalt ergibt 400 mit `-32020`,
    - `cacheScope` ist `private`, `initialize` geht weiter,
    - GET und DELETE ergeben 405,
    - Token für einen anderen MCP ergibt 401,
    - Not-Aus und Sperrregeln wirken in beiden Epochen.
  - Neu für CIMD, gegen einen nachgebauten Metadaten-Server (`http://127.0.0.1` nur im Testmodus erlaubt):
    - Erfolg mit einer Client-Zeile für mehrere Verbindungen,
    - Abweichende `client_id`, fehlende `redirect_uri`, zu groß, Zeitüberschreitung, Weiterleitung und private IP werden abgelehnt,
    - Zwischenspeicher, Erneuerung mit Refresh-Token,
    - Zustimmung zeigt die Domain.
  - `iss` steht in allen Rückleitungen (Erfolg, Ablehnung, Fehler).
- **6 Echt:** auf Coolify ausrollen, Claude und erstmals ChatGPT verbinden. Prüfen: CIMD wird genutzt (eine Client-Zeile), die Version steht im Betriebslog, Lesen geht, ✏️ mit Bestätigung im Client.

**Bewusst nicht dabei** (Spezifikation erlaubt es, bringt uns jetzt nichts):
- `subscriptions/listen`: wir melden `listChanged: false`.
- Rückfragen an die Person mitten im Aufruf (MRTR/Elicitation), z.B. für ⚡. Später prüfen, aber nie als Sicherheitsmechanismus, denn der Client beantwortet sie.
- Sampling, Roots, Logging: veraltet, nutzen wir nicht.
- Tasks-Erweiterung.
- `x-mcp-header`: Parameter wie Repo oder Ordner wären sonst für Proxies sichtbar.
- `outputSchema`/`structuredContent`.
- Scope-Step-up: wir haben einen Scope.

**Risiken:**
- Die v2-API hat sich von 2.0 bis 2.5 noch bewegt, deshalb exakt pinnen.
- Claude und ChatGPT dokumentieren keine Protokollversion. Verhalten unter 2026 erst im echten Test sicher.
- Rückweg: zurück auf 0.7.x mit `DATA_TOWN_RESTORE`. Vor Migration 0011 entsteht automatisch ein Backup (M7).
- Der CIMD-Abruf ist eine neue ausgehende Verbindung des Dienstes web. Bei betreuten Instanzen läuft sie über die feste IP. SSRF ist das Hauptrisiko, daher die Prüfungen in Schritt 4.
- Bestehende Verbindungen per Selbst-Registrierung laufen weiter. Clients wechseln erst bei einer neuen Verbindung auf CIMD, kurzzeitig gibt es dann alte und neue Einträge in „Meine MCPs“.
- `iss` und CIMD brauchen einen festen Aussteller: Auf jeder Instanz `PUBLIC_URL` setzen (auf Coolify prüfen).

**Testbar, wenn:** Claude und ChatGPT sich per CIMD verbinden, Daten lesen und das Betriebslog ihre Protokollversion zeigt. Ein Test-Client mit 2026-07-28 und einer mit 2025-11-25 bekommen dieselben Werkzeuge und Sperren.

## M3a – Rechte pro Bereich (L)

**Stand 17.12.2026: umgesetzt, lokal getestet und als 0.7.4 veröffentlicht** (KONZEPT.md, Abschnitt 8, „Überarbeitung“).

- Umgesetzt:
  - Migration 0012: Tabelle `area_limits` (Stufe und abgeschaltete Aktionen pro Bereich), `mcps.object_levels`, Aktions-Häkchen pro Quelle (bisherige pro Typ auf jede Quelle des Typs übertragen, „ablage.write“ wird „files.create“), KI-Ablage wird normaler Ordner mit derselben Kennung wie beim Abgleich.
  - Berechnung in `src/mcp/limits.ts` und `src/mcp/permissions.ts`: neue Ebenen „Bereich“ und „MCP-Bereiche“, Werkzeuge pro Aktion, Prüfung jeder Aktion auf dem Objekt beim Aufruf (Grund im Log: „Aktion nicht freigegeben“).
  - `PUT /api/admin/areas/:id` (nur Admin), Log „Grenze des Bereichs geändert“; Bereichsauswahl des MCP in Anlegen und Ändern, Erweitern des eigenen MCP mit zweiter Person.
  - Quellen-Popup ohne Person: Schalter pro Bereich, Zurück-Pfeil, aufklappbare Aktionen. MCP-Editor: „Bereiche“ mit Baum, Aktionen pro Quelle.
  - Nextcloud: Werkzeug „Datei anlegen“ mit Ordner, in jedem Ordner mit ✏️, nie überschreibend; KI-Ablage und ihre Prüfung entfallen.
  - Tests: `test/m3a-areas.test.ts` (8, GitHub über echtes HTTP mit MCP-Client), Nextcloud-Tests umgestellt, Datenumstellung der Migration in `test/migrate.test.ts`; 193 Tests grün.
  - Durchlauf im Browser mit Demo-Daten als Admin: Bereich abschalten, Aktion abschalten, zurücksetzen, Protokoll, MCP-Bereiche, „Rechte ansehen“.
- Offen: Bereich „ganze Quelle“ (erst mit einem Connector ohne Objekte), Durchlauf als Prüferin und Mitarbeiter. Vorab erledigt: Die Einstufung ist aus Stadtplan, Liste und Popups entfernt und steht nur noch auf der Seite „Einstufung“ (KONZEPT.md, Abschnitt 7).

Anlass: Der Admin soll pro Ordner, Repo oder Tabelle festlegen, was möglich ist, und das direkt im Quellen-Popup. Person und MCP grenzen weiter ein. Bisher gab es dafür nur die Einstellung pro Quelle und die Einstufung, die nur das Lesen regelt.

- **1 Datenmodell** (Migration 0012):
  - pro Bereich die Obergrenze des Admins: Stufe 👁 ✏️ ⚡, abgeschaltete Aktionen und „erbt vom Elternbereich bzw. von der Quelle“,
  - Quellen ohne Objekte bekommen einen Bereich „ganze Quelle“,
  - bestehende Bereiche erben anfangs die Einstellung der Quelle, nach dem Update ändert sich also nichts,
  - pro MCP eine Auswahl der Bereiche (Standard: alles, was die Person darf). Die Aktions-Häkchen gelten pro Quelle statt pro Quellen-Typ; bisherige Häkchen werden auf jede Quelle des Typs übertragen.
- **2 Berechnung** `src/mcp/permissions.ts`:
  - neue Ebenen „Bereich“ (Admin) und „MCP-Bereiche“, beide auch als Grund, wenn sie sperren,
  - Werkzeuge werden pro Aktion angeboten: nur, wenn sie auf mindestens einem Bereich auf allen Ebenen erlaubt ist,
  - bei jedem Aufruf wird die Aktion auf dem Objekt einzeln geprüft,
  - Tests über echtes HTTP mit dem MCP-Client: Bereich nur lesend, einzelne Aktion abgeschaltet, Person unter der Grenze, MCP auf einen Bereich eingegrenzt, Einstufung sperrt trotz Rechten.
- **3 Schnittstellen und Log:** Obergrenze pro Bereich setzen und auf „erben“ zurücksetzen, Bereichsauswahl des MCP. Jede Änderung einzeln im Log. Erweitern des eigenen MCP braucht wie bisher eine zweite Person, ⚡ auf einem Bereich nur, wenn die Quelle es hergibt.
- **4 Quellen-Popup:**
  - ohne gewählte Person: pro Bereich die Schalter 👁 ✏️ ⚡ mit Zurück-Pfeil zum Erben, die Zeile aufklappbar mit allen Aktionen, gruppiert nach Stufe,
  - mit gewählter Person: ihre Schalter, alles über der Grenze des Bereichs „nicht möglich“ mit Grund.
- **5 MCP-Editor und „Rechte ansehen“:** Auswahl der Bereiche als Baum mit 👁 ✏️ ⚡, Aktionen pro Quelle, die Ansicht nennt die neuen Ebenen.
- **6 Nextcloud:**
  - ✏️ schreibt eine neue Datei in jeden Ordner mit ✏️, nie überschreibend („(2)“), im Log mit Ordner, Dateiname, Person und MCP,
  - die KI-Ablage wird ein normaler Ordner ohne Unterordner pro Person, bestehende Rechte darauf bleiben,
  - die Prüfung „KI-Ablage fehlt“ entfällt,
  - ⚡ (Überschreiben, Löschen in den Papierkorb, Verschieben) folgt später.
- **7 Abschluss:** KONZEPT.md nachziehen (alte Regeln in Abschnitt 8 ersetzen, Schreibziele, Begriffe), Durchlauf im Browser mit Demo-Daten als Admin, Prüferin und Mitarbeiter, Release.

**Testbar, wenn:** ein Admin im Quellen-Popup einen Ordner auf „nur lesen“ stellt und eine einzelne Aktion abschaltet, eine Person darauf nicht mehr bekommen kann, ein MCP auf einen Bereich eingegrenzt nur diesen sieht und die KI bei Nextcloud eine neue Datei in einen freigegebenen Ordner schreibt, aber nichts überschreibt.

## M4b – Nextcloud bearbeiten (M)

**Stand 18.12.2026: umgesetzt, lokal getestet und als 0.7.5 veröffentlicht** (KONZEPT.md, Abschnitt 8, „Nextcloud bearbeiten“).

- Umgesetzt:
  - `src/connectors/nextcloud/dav.ts`: ETag beim Lesen, `PUT` mit `If-Match`, `MOVE` ohne Überschreiben, `DELETE`, Capabilities (Versionen, Papierkorb, Versions-Labels), Label per `PROPPATCH`; 412, 423 und 403 als verständliche Meldungen.
  - Werkzeuge `nextcloud_edit_file`, `nextcloud_replace_file`, `nextcloud_rename_file`, `nextcloud_create_folder`, `nextcloud_rename_folder`, `nextcloud_move` (mit ✏️ am Ziel über `alsoRequires`), `nextcloud_delete`; „Datei lesen“ nennt die Version und sagt bei gekürzten Dateien, dass nur Textstellen gehen. „Global“ geht bis ⚡.
  - Strukturänderungen ziehen die Objekte sofort nach (`applyStructureChange`): neuer Pfad für Ordner und alles darunter, verschobener Ordner behält die Einstufung als eigene, gelöschte gelten als verschwunden.
  - Prüfungen „Versionen“ und „Papierkorb“ mit `disables`: Die Aktion ist dann in der ganzen Quelle „nicht möglich“ (Werkzeug nicht angeboten, Aufruf abgelehnt, im Quellen-Popup ausgegraut mit Grund).
  - `old_text` und `new_text` stehen im Log nur als Länge.
  - Tests: `test/m4b-nextcloud-edit.test.ts` (10) gegen die erweiterte nachgebaute Nextcloud; 203 Tests grün, auch mit MCP_TEST_ERA=legacy.
- Offen: Durchlauf im Browser mit einer echten Nextcloud.

Anlass: Die KI soll bestehende Dateien in der Nextcloud ändern und Ordner pflegen können, nicht nur neue Dateien anlegen.

- **1 Connector:**
  - „Datei lesen“ liefert die Versionskennung (ETag) mit,
  - neue Werkzeuge: Textstelle ersetzen ✏️, ganze Datei ersetzen ✏️ (nur vollständig gelesene Dateien), Datei umbenennen ✏️, Ordner anlegen ✏️, Ordner umbenennen ✏️, Datei oder Ordner verschieben ⚡, Datei oder Ordner löschen ⚡ (in den Papierkorb),
  - Bearbeiten nur mit passender Versionskennung (`If-Match`), gesperrte Dateien werden abgelehnt,
  - jedes Werkzeug prüft zusätzlich die Rechte, die die Nextcloud pro Datei meldet.
- **2 Rechte:**
  - Verschieben braucht ⚡ am alten Ort und ✏️ am Ziel, nie lockerer (🟢 → ⚪ → 🟡), nie nach ⬜ oder 🔴, geteilte Ordner anderer nie,
  - verschobene Ordner behalten ihre Einstufung als eigene,
  - „Global“ geht bei Nextcloud bis ⚡, mit zweiter Person.
- **3 Ampel:** Prüfung auf Versionen und Papierkorb bei jeder Synchronisierung (Capabilities), „nicht möglich“ mit Grund, wenn sie aus sind, 🟡 je nach „Global“, Hinweis zum Ausdünnen der Versionen in der Hover-Karte.
- **4 Kennzeichnung:** Versions-Label „Data Town für ‹Person› · MCP ‹Name›“ ab Nextcloud 26, Log mit altem und neuem Pfad, Person und MCP, ohne Inhalt.
- **5 Tests** gegen die nachgebaute Nextcloud, erweitert um Versionen, Papierkorb, Sperren und ETags: inzwischen geändert, gesperrt, Textstelle doppelt, gekürzte Datei ganz ersetzen, Verschieben von 🟡 nach ⚪, geteilten Ordner verschieben, Versionen aus.
- **6 Abschluss:** Durchlauf im Browser, KONZEPT.md nachziehen, Release.

**Testbar, wenn:** eine KI in einer Textdatei der Nextcloud eine Stelle ändert und die Nextcloud die alte Version mit Label zeigt, eine gleichzeitige Änderung durch eine Person abgelehnt wird und Verschieben in einen lockerer eingestuften Ordner nicht geht.

## M4c – Dateien über kurzlebige Adressen (S)

**Stand 18.12.2026: umgesetzt, lokal getestet und als 0.7.6 veröffentlicht** (KONZEPT.md, Abschnitt 8, „Dateien über kurzlebige Adressen“).

- Umgesetzt:
  - Migration 0013: Tabelle `file_transfers` (nur Hash des Tokens, Verbindung, Quelle, Aktion, Pfad, Name oder Version, Ablauf, eingelöst).
  - Werkzeuge `nextcloud_download_link` (👁 „Datei herunterladen“, 5 Minuten), `nextcloud_upload_new_link` („Datei anlegen“, 15 Minuten, nie überschreibend) und `nextcloud_upload_replace_link` („Datei bearbeiten“, 15 Minuten, nur mit Versionskennung). Jede Adresse nur einmal, höchstens 50 MB.
  - `GET` und `PUT /dateien/<token>` ohne Anmeldung: prüfen beim Einlösen Verbindung, MCP, Person, Not-Aus, Arbeitszeit und die Aktion auf dem Pfad erneut, reichen die Bytes unverändert durch. Log-Eintrag „Datei übertragen“ mit Pfad, Größe und Prüfsumme, nie Inhalt oder Adresse.
  - Tests: `test/m4c-transfers.test.ts` (8) gegen die nachgebaute Nextcloud, jetzt auch mit Binärdateien; 211 Tests grün, auch mit MCP_TEST_ERA=legacy.
- Offen: Test mit echtem Claude oder ChatGPT in einer Sandbox (dort `PUBLIC_URL` prüfen, die Sandbox braucht Zugang zur Instanz).
- Danach: Freigabelinks (⚡, Einzelheiten offen).

## Nach v1

### M8 – Anonymisierung live (M)

- Schritt „Anonymisieren“ in der Pipeline nach dem Filtern (z.B. mit Microsoft Presidio, Deutsch)
- Schalter pro Datenquelle für Admins; Ausschalten nur mit Begründung und Zustimmung eines Prüfers (Richtung bestätigt am 13.12.2026, siehe KONZEPT.md, Abschnitt 10)
- Vorher: Oberfläche für die Mitsprache der Admins, was anonymisiert wird und was nicht, separat entwerfen; danach die Einzelfragen

**Testbar, wenn:** ein MCP eine Mail aus einem 🟡-Ordner liest und Namen sowie Adressen durch Platzhalter ersetzt sind.

Kann vorgezogen werden, z.B. wenn es ein Pilotkunde oder sein Betriebsrat wünscht.

### M9 – Index und Suche: gestrichen

Gestrichen am 21.12.2026: Data Town speichert keine Inhalte (KONZEPT.md, Abschnitt 1). „Änderungen seit …“ und die pgvector-Angabe in `/health` sind entfernt, das Datenbank-Image bleibt.

### M10 – OAuth-Quellen: Notion, Miro, MS Teams (L)

Grundlage: KONZEPT.md, Abschnitt 5, „Jeder Connector hat Objekte“ und „OAuth-Quellen“. Anlass: Test in Produktion mit eigenen Zugängen.

**Stand 18.12.2026: Schritte 1 bis 6 umgesetzt, lokal getestet (221 Tests, Migration 0014) und als 0.8.0 veröffentlicht. Der Test in Produktion mit eigenen Zugängen steht noch aus.**

- **1 OAuth im Zugangs-Modul:** Anmeldung mit Code und PKCE, Rückleitung über eine feste Adresse von Data Town, Tokens im Tresor, Erneuerung vor Ablauf und nacheinander pro Quelle (rotierende Refresh-Tokens). Scheitert die Erneuerung: `AccessError`, Quelle 🔴 mit „Neu verbinden“.
- **2 „Quelle anbinden“:** Fenster mit alphabetischem Raster aller Quellen (Icon, Name, Suchfeld), danach der Assistent der Quelle. Icons im Repo. `depth` fällt aus der Connector-Schnittstelle.
- **3 Notion:** Formular für Client-ID und Secret der eigenen Integration, Anmeldung per OAuth. Objekte: geteilte Seiten und Datenbanken als Baum. Werkzeuge 👁: Seiten auflisten, suchen (Treffer nur aus freigegebenen Objekten), Seite oder Datenbank lesen.
- **4 Miro:** wie Notion. Objekte: Boards. Werkzeuge 👁: Boards auflisten, Board lesen (Elemente als Text).
- **5 MS Teams:** wie Notion, über Microsoft Graph. Objekte: Teams und Kanäle. Werkzeuge 👁: Kanäle auflisten, Nachrichten eines Kanals lesen. Hinweis im Formular: Admin-Zustimmung für `ChannelMessage.Read.All` nötig.
- **6 Tests** gegen nachgebaute APIs der drei Anbieter (Anmeldung, Erneuerung, gescheiterte Erneuerung, Filtern gesperrter Objekte).
- **7 Abschluss:** Anleitung in EINRICHTUNG.md (OAuth-App beim Anbieter anlegen, Rückleitungs-Adresse), Release, Test in Produktion mit eigenen Zugängen.

Gmail braucht nichts Neues: Mail-Quelle mit `imap.gmail.com`, Zugang C und Google-App-Passwort.

**Testbar, wenn:** ein MCP über Data Town eine freigegebene Notion-Seite liest, eine gesperrte Unterseite weder in der Suche noch beim Lesen erscheint und ein widerrufener Zugang die Quelle auf 🔴 „Neu verbinden“ setzt.

### M11 – Protokoll nur mit Kennungen (S)

Grundlage: KONZEPT.md, Abschnitt 10, „Nur Kennungen“ (bestätigt am 21.12.2026).

**Stand 21.12.2026: umgesetzt, lokal getestet (232 Tests) und als 0.8.1 veröffentlicht. Der Test in Produktion steht noch aus.**

- Connectoren melden pro Ergebnis eine Kennung (`logRef`), das Log speichert sie als `refs`. Parameter nur noch als Zahl, Ja/Nein oder feste Auswahl, keine Pfade, Suchbegriffe, Dateinamen und Meldungen der Quelle.
- Gilt auch für „Datei übertragen“, die Anzeige im Protokoll und beide Exporte. Alarme und Schreiblimit zählen unverändert.
- Keine Migration: Ältere Einträge bleiben bis zur Löschfrist, wie sie sind.
- Auch außerhalb des Protokolls weniger speichern: kurzlebige Adressen samt Dateipfad werden beim Einlösen gelöscht, sonst nach Ablauf im Worker; verschwundene Objekte gehen nach der Löschfrist; Repo-Beschreibungen werden nicht mehr gespeichert (vorhandene entfernt die nächste Synchronisierung).

**Testbar, wenn:** nach Suchen, Lesen, Verschieben und Übertragen von Dateien weder Suchbegriff noch Dateiname im Protokoll stehen, aber die Kennung der Datei.

### M12 – MCP nur aus bestimmten Netzen (S)

Grundlage: KONZEPT.md, Abschnitt 9, „Nur aus bestimmten Netzen“ (bestätigt am 21.12.2026).

**Stand 21.12.2026: umgesetzt, lokal getestet (232 Tests) und als 0.8.1 veröffentlicht. Der Test in Produktion steht noch aus.**

- Migration 0015: `mcps.allowed_networks`. Prüfung in `src/safety/networks.ts`, am MCP-Endpunkt und beim Einlösen von Datei-Adressen.
- Feld „Nur aus diesen Netzen erreichbar“ unter „Zugriff ändern“ des MCP, sichtbar auch in „Rechte ansehen“ und im Prüfbericht.
- `X-Forwarded-*` gilt nur noch vom direkten Gegenüber (vorher von jeder Stelle), eine vom Client gefälschte Adresse zählt nicht.

**Testbar, wenn:** ein MCP mit eingetragenem Firmennetz aus dem Büro antwortet und aus einem anderen Netz mit Grund ablehnt.

## Parallel: Pilotkunde und Betriebsrat

Eine Betriebsvereinbarung dauert erfahrungsgemäß Wochen bis Monate. Deshalb:
- Den Pilotkunden schon **während M2 und M3** ansprechen.
- Gespräche mit Betriebsrat und DSB parallel starten. Material sind das Konzept, der Regelkatalog und das Logging-Konzept.
- Wünsche aus diesen Gesprächen fließen in M6 ein.
