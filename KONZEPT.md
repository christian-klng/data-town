# data-town – Konzept

Stand: 12.12.2026 · Status: Konzept vollständig, alle Grundsatzentscheidungen bestätigt

## 1. Zweck und Abgrenzung

data-town steuert zentral, **was KI über MCP aus den Datenquellen des Unternehmens lesen und schreiben darf**, und protokolliert jeden Zugriff.

Nicht Teil der App:
- **Logins der Mitarbeiter direkt in die Dienste** (WordPress, Nextcloud, GitHub …). Die bleiben Sache des Kunden und seiner Dienste.
- **Kopien der Inhalte.** Die Quelle bleibt die maßgebliche Stelle. Standardmäßig speichert die App nur die Struktur und ruft Inhalte bei jeder Anfrage live ab. Später ist ein freiwilliger Index pro Objekt möglich (siehe 13).

**Jeder Kunde erhält eine eigene Instanz** mit eigener Datenbank, eigenem Tresor und eigenem Login (siehe 12).

data-town ist **unabhängig vom KI-Tool**: Jeder MCP-fähige Client (Claude, ChatGPT, Gemini …) kann sich verbinden. Die Kontrolle über die Daten liegt allein in data-town und wird nicht an das KI-Tool abgegeben. Welches KI-Tool genutzt wird, regelt das Unternehmen organisatorisch, nicht die App.

Grundsatz: Identität und Datenzugang sind getrennt. Mitarbeiter weisen sich nur gegenüber der App aus. Zugangsdaten zu den Quellen hält allein die App. Sie ist das einzige Tor zu den Daten.

```
Mitarbeiter ──Login (Passwort + 2. Faktor)──▶ eigenes Konto in data-town
     │
 KI-Client ──MCP/OAuth──▶ data-town ──prüft Rechte & Regeln──▶ Tresor mit Zugängen
                              │
              ┌───────────────┼───────────────┐
          Mailserver      Nextcloud         GitHub
```

## 2. Begriffe

| Begriff | Bedeutung |
|---|---|
| **Datenquelle** | angebundener Dienst, z.B. Mailserver, Nextcloud, GitHub |
| **Objekt** | Teil einer Quelle: Postfach/Ordner, Nextcloud-Ordner, Repository, Tabelle |
| **Einstufung** | Schutzstufe eines Objekts (🟢 ⚪ 🟡 🔴) |
| **Aktion** | etwas, das ein MCP tun kann, z.B. „Mail lesen“, „Entwurf speichern“ |
| **MCP** | persönlicher Zugang eines Mitarbeiters für seinen KI-Client, mit eigenen Rechten |
| **Schreibziel** | fester Ort, an den ein MCP schreiben darf (Entwürfe, KI-Ablage, Issues/PRs) |
| **Regel** | Sperr- oder Alarmregel aus dem Katalog, mit Aktionen bei Auslösung |

## 3. Rollen

| Rolle | Darf |
|---|---|
| **Admin** | alles verwalten, immer mit zweitem Faktor. Darf **die eigenen MCPs nicht freigeben**, das tut ein anderer Admin. Gibt es nur einen Admin, stimmt ein Prüfer zu. Gibt es auch keinen Prüfer, wird die Freigabe sichtbar markiert und geloggt. |
| **Prüfer** (Betriebsrat, DSB) | Regeln, Rechte und pseudonymisierte Auswertungen lesen. Zweite Person beim Aufdecken von Klarnamen. Ändert nichts. |
| **Mitarbeiter** | „Meine MCPs“: Verbindungsadresse, eigene Rechte, **eigenes Log** (Transparenz, Auskunftsrecht nach DSGVO) |

## 4. Identität und Login

- **Eigene Konten:** Die App verwaltet ihre Nutzer selbst. Einen externen Login-Dienst (IdP) braucht es nicht.
- **Anlegen:** Admins legen Nutzer an (Name, E-Mail-Adresse, Rolle), eine Selbstregistrierung gibt es nicht. Die Person bekommt einen **Einladungslink** (7 Tage gültig, nur einmal nutzbar) und legt ihr Passwort selbst fest. Den Link gibt der Admin weiter, z.B. per E-Mail oder Chat. Einen Versand durch die App gibt es erst, wenn sie E-Mails verschicken kann.
- **Passwörter:** mindestens 12 Zeichen, gespeichert nur als Hash (scrypt). Nach 10 Fehlversuchen ist das Konto 15 Minuten gesperrt.
- **Zweiter Faktor:** über eine Authenticator-App (TOTP). Für Admins Pflicht und schon bei der ersten Anmeldung eingerichtet, für alle anderen freiwillig. Dazu gibt es 10 Wiederherstellungscodes.
- **Passwort vergessen oder Handy verloren:** Ein Admin setzt das Konto zurück (Passwort und zweiter Faktor) und gibt einen neuen Link weiter. Das eigene Konto setzt ein anderer Admin zurück. Alles wird protokolliert.
- **KI-Clients** verbinden sich per OAuth mit dem MCP-Endpunkt der App, wie es der MCP-Standard vorsieht. Die Person meldet sich dafür mit ihrem Konto an. Feste Tokens gibt es nicht.
- **Entscheidend ist die Person, nicht das KI-Tool:** Es gibt keine Liste erlaubter Clients. Den Namen des Clients protokolliert die App nur zur Information.
- **Wird ein Mitarbeiter in der App deaktiviert,** sind alle seine MCPs sofort gesperrt.

## 5. Datenquellen und Zugang

**Die Quellen sind erweiterbar.** Mailserver, Nextcloud und GitHub sind nur der Anfang, weitere Anbieter kommen laufend hinzu.

**Connectors in zwei Tiefen**, beide hinter derselben Connector-Schnittstelle:

| | Tief | Flach |
|---|---|---|
| Wofür | Quellen mit sensiblen Daten (Mail, Dateien, Datenbanken) | weniger heikle Dienste (Kalender, Projekttools, CRM) |
| Einstufung | pro Ordner, Repo oder Tabelle | eine Stufe für die ganze Quelle |
| Rechte | Aktionen + Objekte + Schreibziele | nur Aktionen |

**Jeder Connector liefert:**
1. ein Formular oder eine OAuth-Anmeldung für den Zugang,
2. eine Gesundheitsprüfung,
3. einen Aktionskatalog, in dem jede Aktion einer Stufe 👁 ✏️ ⚡ zugeordnet ist,
4. nur bei tiefen Connectors: die Struktur für Synchronisierung und Einstufung,
5. Inhalte immer im **einheitlichen Dokument-Format**: Text plus Metadaten (Quelle, Objekt, Einstufung, ID),
6. optional die Fähigkeit **„Änderungen seit …“**, also was sich seit einem Zeitpunkt geändert hat. Das braucht später der Index.

**Zugangs-Modul:** Ein eigenes kleines Modul speichert die Zugangsdaten verschlüsselt, erneuert sie bei Bedarf und meldet Fehler an die Gesundheitsprüfung. Ein externer Zugangs-Helfer (z.B. Nango selbst gehostet) wird erst geprüft, wenn viele OAuth-Anbieter dazukommen. Er lässt sich hinter der Connector-Schnittstelle austauschen.

Pro Quelle hält die App einen technischen Zugang im Tresor. Dieser Zugang ist **schon bei der Quelle selbst auf das Nötigste beschränkt**, die Regeln der App kommen obendrauf.

**Drei Zugangsmuster:**
- **A – zentral, im Namen eines Nutzers:** z.B. Dovecot-Master-User, Google-Dienstkonto mit Delegierung, Entra-App
- **B – zentral über ein technisches Konto:** z.B. GitHub App, Nextcloud-Nutzer mit freigegebenen Ordnern, Datenbanknutzer
- **C – pro Nutzer, zentral verwahrt** (Notlösung): Der Mitarbeiter hinterlegt einmal ein App-Passwort, der Admin kann es widerrufen.

**Quellen in v1:**

| Quelle | Zugang | Hinweis |
|---|---|---|
| **Mailserver (IMAP)** | beides möglich, der Admin wählt beim Einrichten: A (zentraler Master-User, z.B. bei eigenem Dovecot) oder C (App-Passwort pro Mitarbeiter, z.B. bei gehostetem Mail) | IMAP kann nicht senden, dafür wäre SMTP nötig |
| **Nextcloud** | B: technischer Nutzer, Ordner werden für ihn freigegeben | **Voraussetzung:** Der Kunde hat einen Nextcloud-Admin, der den technischen Nutzer anlegt. Sieht keine privaten Dateien der Mitarbeiter. |
| **GitHub** | B: GitHub App, Repos einzeln ausgewählt. Installierbar in einer Organisation (empfohlen) oder in einem persönlichen Konto. | `main` muss geschützt sein |

**Kontozuordnung:** Für jeden Mitarbeiter speichert die App, welches Konto er in welcher Quelle hat (Postfach, GitHub-Nutzer …). Die App schlägt das über die E-Mail-Adresse vor, der Admin bestätigt.

## 6. Synchronisierung und Gesundheitsprüfung

- **Was:** nur die Struktur. Ordner, Postfächer, Repos, später Tabellen und Kanäle.
- **Wann:** stündlich, dazu ein Knopf „Jetzt synchronisieren“.
- **Neue Objekte:** ⬜ nicht eingestuft, also gesperrt, und der Admin bekommt einen Hinweis.
- **Verschwundene Objekte:** werden markiert, nicht gelöscht, damit alte Log-Einträge lesbar bleiben.
- **Gesundheitsprüfung** im selben Durchgang, mit Ampel 🟢🟡🔴 pro Quelle:
  - erreichbar?
  - Zugang gültig?
  - Läuft ein Token oder Zertifikat bald ab?
  - Hat das technische Konto plötzlich **mehr** Rechte als vorgesehen?

## 7. Einstufung

| Stufe | Bedeutung | Für MCPs |
|---|---|---|
| ⬜ Nicht eingestuft | neu aus der Synchronisierung | gesperrt |
| 🟢 Öffentlich | darf jeder sehen | frei vergebbar |
| ⚪ Intern | normale Firmendaten | frei vergebbar |
| 🟡 Personenbezogen | Namen, Kontakte, Kundendaten | vergebbar, überall markiert, von Alarmregeln beobachtet |
| 🔴 Gesperrt | Geschäftsgeheimnisse, Art. 9 DSGVO (Gesundheit, Gehalt, Bewerbungen) | nie vergebbar, für die KI unsichtbar |

- **Vererbung:** Unterordner erben die Stufe des Ordners. Eine lockerere Ausnahme erzeugt eine Warnung.
- **Vorschläge:** Die App schlägt anhand von Namen eine Stufe vor. Entscheiden muss ein Admin.
- **Die Einstufung regelt nur das Lesen.** Für das Schreiben gelten die Schreibziele (siehe 8).

## 8. Rechtemodell

**Drei Ebenen, jede schränkt nur weiter ein:** global → Mitarbeiter → MCP.

**Aktionen in drei Stufen:**
- 👁 **Lesen:** ändert nichts.
- ✏️ **Entwurf:** legt etwas ab, das ein Mensch prüft. Lässt sich rückgängig machen.
- ⚡ **Ausführen:** wirkt nach außen oder ist endgültig. **In v1 global gesperrt.**

| Quelle | 👁 Lesen | ✏️ Entwurf | ⚡ Ausführen (v1 gesperrt) |
|---|---|---|---|
| Mail | Ordner auflisten, Mails suchen, Mail lesen, Anhang lesen | Entwurf speichern, markieren, verschieben | Senden (braucht SMTP), Löschen |
| Nextcloud | Ordner auflisten, Dateien suchen, Datei lesen | Datei in KI-Ablage schreiben | Überschreiben, Löschen, Freigabelink erstellen |
| GitHub | Repos auflisten, Code lesen, Issues/PRs lesen | Issue/Kommentar anlegen, Branch + PR erstellen | Mergen, auf `main` pushen, Löschen |

**Wann eine Aktion erlaubt ist:**
- Eine Aktion ist nur erlaubt, wenn sie **auf allen drei Ebenen** erlaubt ist **und** das Objekt freigegeben ist.
- Nicht erlaubte Aktionen werden der KI **gar nicht angeboten**.

**Schreibziele:** Geschrieben wird nur an feste Orte:
- Mail: Entwürfe-Ordner
- Nextcloud: Ordner „KI-Ablage“
- GitHub: Issues und PRs in freigegebenen Repos

**Grundregel Postfächer:**
- Der MCP eines Mitarbeiters sieht nur dessen **eigenes Postfach**.
- Gemeinsame Postfächer (info@, rechnung@) gibt der Admin gezielt frei.
- Fremde persönliche Postfächer sind nie freigebbar.

**Vorlagen pro MCP:**
- **Nur lesen:** 👁 ohne „Anhang lesen“
- **Lesen + Entwürfe:** 👁 + ✏️
- **Benutzerdefiniert:** eigene Auswahl

## 9. Regeln und Workflows

**Aufbau einer Regel:**
- Eine Regel besteht aus Auslöser, Bedingung und Aktion(en).
- Sie gilt global, pro Mitarbeiter oder pro MCP.
- Es gibt einen festen Katalog zum An- und Ausschalten mit anpassbaren Werten. Eigene Regeln kommen später.

| Regel | Art | Standard-Aktion |
|---|---|---|
| Höchstens X Datensätze pro Abfrage | Sperre (vor der Abfrage) | blockieren |
| Höchstens X Schreibvorgänge pro Stunde | Sperre | blockieren |
| Zugriff nur zu Arbeitszeiten | Sperre | blockieren |
| Ungewöhnlich viele Abfragen | Alarm (danach/regelmäßig) | E-Mail an Admin |
| Viele Abfragen auf 🟡 Daten | Alarm | E-Mail + Aufgabe |
| Mehrere fehlgeschlagene Logins | Alarm | E-Mail, MCP deaktivieren |
| Quelle steht auf 🔴 | Alarm | E-Mail, ggf. SMS |

**Mögliche Aktionen:**
- E-Mail
- SMS
- MCP oder Mitarbeiter deaktivieren
- Aufgabe anlegen (in einer einfachen Aufgabenliste in der App)

**Automatisch Deaktiviertes** kann nur ein Admin wieder einschalten, und das wird geloggt.

**Benachrichtigungen:**
- **E-Mail:** Die App verschickt über den SMTP-Server des Kunden. Er wird im Einrichtungsassistenten eingetragen, es gibt eine Test-Mail-Funktion.
- **SMS:**
  - optional, über einen SMS-Anbieter mit EU-Sitz (z.B. seven.io) mit dem eigenen Konto des Kunden,
  - hinter einer kleinen Anbieter-Schnittstelle, sodass weitere Anbieter leicht dazukommen,
  - ohne SMS-Konto fallen SMS-Aktionen auf E-Mail zurück.

**Standardwerte** (jeder Kunde kann sie ändern):

| Einstellung | Standard |
|---|---|
| Höchstens Datensätze pro Abfrage | 100 |
| Höchstens Schreibvorgänge pro Stunde und MCP | 20 |
| „Ungewöhnlich viele Abfragen“ | mehr als 5× der Durchschnitt der letzten 14 Tage |
| Fehlgeschlagene Logins bis zur Sperre | 5 in 15 Minuten |
| Zugriff nur zu Arbeitszeiten | aus |
| Löschfrist des Logs | 90 Tage, wird in der Betriebsvereinbarung festgelegt |

## 10. Logging und Mitbestimmung

**Was protokolliert wird:**
- Logins in die App und Verbindungen der MCPs
- jeder MCP-Aufruf: wer, welcher MCP, welche Aktion, welches Objekt, Parameter, Anzahl Ergebnisse, erlaubt oder von welcher Regel blockiert
- Schreibvorgänge: Ziel und Kennung des Entwurfs
- Änderungen durch Admins: Rechte, Regeln, Einstufungen, Quellen
- Aufdeckungen von Klarnamen

**Was nicht protokolliert wird:** die Inhalte der Ergebnisse.

**Wie protokolliert wird:**
- Das Log ist **nur erweiterbar**, Einträge lassen sich nachträglich nicht ändern.
- Die **Löschfrist** ist einstellbar und wird in der Betriebsvereinbarung festgelegt.

**Mitbestimmung:** Weil es einen Betriebsrat gibt, braucht es eine **Betriebsvereinbarung** (§ 87 Abs. 1 Nr. 6 BetrVG). Die App unterstützt das so:
- Auswertungen sind **pseudonymisiert** und zeigen „MA-0042“ statt Namen.
- **Klarnamen** gibt es nur mit Begründung und Zustimmung eines Prüfers.
- Der **Regelkatalog** kann Anlage der Betriebsvereinbarung werden, insbesondere die automatische Deaktivierung.

## 11. Sicherheit der App selbst

Die App ist das wertvollste System, weil sie alle Zugänge hält. Deshalb:
- **Tresor verschlüsselt:** Der Schlüssel liegt nicht in derselben Datenbank.
- **Zweiter Faktor:** für Admins Pflicht, für alle anderen freiwillig (siehe 4).
- **Schutz vor Passwort-Raten:** Sperre nach Fehlversuchen. Jeder Code aus der Authenticator-App gilt nur einmal.
- **HTTPS:** Weil Passwörter über das Netz gehen, laufen Kundeninstanzen nur mit HTTPS.
- **Not-Aus:** global, pro Quelle, pro Mitarbeiter.
- **Ausfall:** Fällt die App aus, fallen alle MCPs aus. Also Backups der Konfigurationsdatenbank und eine Überwachung der App selbst.

## 12. Bereitstellung: eine Instanz pro Kunde

**Zwei Betriebsvarianten**, beide mit derselben Vorlage:
- **Betreut:** Die Instanz läuft auf eurem Coolify-Server. Ihr seid Auftragsverarbeiter, mit jedem Kunden braucht es einen AVV.
- **Selbst betrieben:** Die Instanz läuft auf dem Server des Kunden. Ihr liefert die Vorlage und Updates und habt keinen Zugriff auf Daten.

- **Eine Instanz** besteht aus App, Hintergrundprozess, Datenbank und Tresor. Weitere Dienste braucht sie nicht, auch keinen Login-Dienst.
- **Ein Vorlage-Paket** (Docker Compose bzw. Coolify-Vorlage) richtet eine neue Instanz in wenigen Minuten ein. Der Rest geschieht über einen Einrichtungsassistenten in der App: erster Admin mit zweitem Faktor, erste Quelle.
- **Ein Repo** enthält den Code und die Coolify-Vorlage (Ordner `deploy/`).
- **Release:** Ein Versions-Tag lässt GitHub Actions ein Docker-Image mit fester Versionsnummer bauen und in die Registry legen.
- **Updates bei betreuten Instanzen:** Dein Coolify folgt dem Repo, du spielst neue Versionen ein.
- **Öffentlich:** Repo und Image sind öffentlich. Für das Einrichten braucht es keine Zugangsdaten zur Registry. Ein Vertragsende lässt sich deshalb nicht technisch durchsetzen (z.B. durch Sperren von Updates), sondern nur vertraglich.
- **Updates bei selbst betriebenen Instanzen:** Der Kunde nutzt die Vorlage-Datei. Für ein Update erhöht er die Versionsnummer in Coolify. Die App zeigt „Update verfügbar“.
- **Kein automatisches „latest“:** Instanzen laufen nur auf freigegebenen Versionsnummern. Die Version ist in der App sichtbar.
- **Beim Start** legt die App ein Backup an und spielt Datenbankänderungen automatisch ein. Das muss auch klappen, wenn ein Kunde Versionen überspringt. **Rollback** heißt: vorherige Version starten und das Backup einspielen.
- **Betreiber-Sicht:** Ein zentraler Überblick über alle Instanzen zeigt nur Gesundheit und Version, **nie Kundendaten oder Logs**. Selbst betriebene Instanzen erscheinen dort nur, wenn der Kunde zustimmt.
- **Pro Instanz:** eigener Tresor-Schlüssel und eigene Backups. Eine Instanz kann wiederhergestellt werden, ohne andere Kunden zu berühren.
- **OAuth-Apps** (Google, Microsoft …) registriert jeder Kunde in seinem eigenen Konto als interne App.

## 13. Technische Architektur

Leitlinie: so wenige Bausteine wie möglich, denn jeder Baustein muss in jeder Kundeninstanz betrieben, gesichert und aktualisiert werden.

```
                  Coolify (TLS, Domain, Backups)
┌──────────────────────────────────────────────────────────┐
│  data-town Image (eines, in zwei Rollen gestartet)       │
│                                                          │
│  ┌───────── web ─────────┐     ┌──────── worker ───────┐ │
│  │ Admin-Oberfläche      │     │ Synchronisierung      │ │
│  │ API                   │     │ Gesundheitsprüfung    │ │
│  │ MCP-Endpunkt          │     │ Alarmregeln           │ │
│  │ OAuth-Server für MCP  │     │ E-Mail / SMS          │ │
│  │ Rechte + Sperrregeln  │     │ Log-Löschfrist        │ │
│  └──────────┬────────────┘     └──────────┬────────────┘ │
│             └────────────┬────────────────┘              │
│                    PostgreSQL                             │
│   Konfiguration · Tresor (verschlüsselt) · Log · Jobs    │
└──────────────────────────────────────────────────────────┘
                                      │ Connectors
                           Mail · Nextcloud · GitHub · …
```

**Sprache:** TypeScript für alles (Oberfläche, API, MCP, Worker).
- Unterbau: Node.js, ein schlanker Server (z.B. Fastify), offizielles MCP-SDK.
- Oberfläche: React mit einer fertigen Komponenten-Bibliothek.

**Datenbank:** nur PostgreSQL, kein Redis, kein Vault.
- Postgres enthält Konfiguration, Tresor, Log und Job-Warteschlange (z.B. pg-boss).
- Das Log ist in Monatsabschnitte geteilt, damit die Löschfrist ganze Monate entfernen kann.

**Tresor:**
- Jeder Zugang wird einzeln verschlüsselt (AES-256-GCM).
- Der Hauptschlüssel kommt als Secret aus Coolify und liegt nie in der Datenbank. Er lässt sich wechseln.

**Log, das sich nicht nachträglich ändern lässt:**
- Die App darf in die Log-Tabelle nur schreiben, nicht ändern oder löschen. Das stellen die Rechte in der Datenbank sicher.
- Jeder Eintrag enthält einen Prüfwert des vorherigen Eintrags.
- Nur der Löschfrist-Job hat ein eigenes Löschrecht.

**OAuth für MCP:**
- Die App ist selbst der OAuth-Server für die KI-Clients, inklusive Selbst-Registrierung der Clients nach MCP-Standard.
- Angemeldet wird mit dem eigenen Konto der Person, mit zweitem Faktor, wo er eingerichtet ist.
- Jedes Token kann sie sofort widerrufen.

**Adressen:** Jeder MCP hat eine eigene Adresse (`/mcp/<id>`). Ein Token gilt nur für genau diesen MCP.

**Connectors:**
- fest eingebaute Module im Repo (`connectors/<name>`), keine nachladbaren Plugins,
- neue Connectors kommen per Update.

**Ablauf einer MCP-Anfrage:**
1. Token prüfen.
2. Effektive Rechte laden (global ∩ Mitarbeiter ∩ MCP). Sie werden zwischengespeichert und bei jeder Änderung verworfen.
3. Sperrregeln anwenden.
4. Connector mit dem Zugang aus dem Tresor ausführen.
5. 🔴-Objekte und nicht freigegebene Objekte aus dem Ergebnis entfernen.
6. Log-Eintrag schreiben.
7. Antwort an den KI-Client.

Die Alarmregeln wertet der Worker danach asynchron aus.

**Daten, Index und Anonymisierung (Ausbau nach v1, Architektur vorbereitet):**
- **Live ist der Standard.** Ohne ausdrückliche Freigabe wird nichts kopiert.
- **Anonymisierung live:** Ein zusätzlicher Schritt in der Pipeline ersetzt Namen, E-Mail-Adressen usw., bevor das Ergebnis an die KI geht. Er kommt nach dem Filtern. Daraus wird die Rechte-Option „🟡 nur anonymisiert lesen“. Werkzeug z.B. Microsoft Presidio (Open Source, kann Deutsch).
- **Freiwilliger Index pro Objekt:**
  - Der Admin schaltet „Indexieren“ pro Ordner oder Repo ein. Bei 🔴 geht das nie, bei 🟡 nur anonymisiert, und zwar *vor* dem Speichern.
  - Der Index ist ein Zwischenspeicher: Er lässt sich jederzeit aus der Quelle neu aufbauen, übernimmt Löschungen der Quelle und hat eine eigene Löschfrist.
  - Suchergebnisse werden nach den effektiven Rechten gefiltert und geloggt. Details holt der MCP live aus der Quelle.
  - Technik: Volltextsuche in PostgreSQL und Vektoren mit **pgvector**, also kein neuer Baustein.
- **Vektoren sind Daten:** Aus ihnen lässt sich Text teilweise zurückgewinnen, sie erben deshalb die Einstufung ihres Objekts.
- **Embedding-Modell:** Ein externer Anbieter braucht einen AVV, ein lokales Modell braucht mehr Rechenleistung. Das wird bei M9 entschieden.

**Netzwerk bei betreuten Instanzen:**
- Dein Server hat eine feste ausgehende IP, die Kunden in ihrer Firewall freischalten.
- Wer seine Quellen nicht nach außen öffnen will, nimmt die selbst betriebene Variante.
- Kein VPN pro Kunde.

**Deploy-Paket** (`deploy/docker-compose.yml`):
- `web` und `worker`: dasselbe Image,
- `postgres` als Image mit pgvector (von Anfang an, damit später keine Umstellung nötig ist).

TLS, Domain und tägliche Datenbank-Backups übernimmt Coolify.

## 14. Umfang

**v1:**
- Quellen: Mailserver (IMAP), Nextcloud, GitHub
- Aktionen: 👁 und ✏️, ⚡ gesperrt
- Regeln: fester Katalog
- Benachrichtigung per E-Mail und SMS
- Rollen: Admin, Prüfer, Mitarbeiter

**Später:**
- ⚡-Aktionen (z.B. Senden über SMTP)
- weitere Quellen: WordPress, Gmail, MS Teams
- eigene Regeln
- Anbindung externer Ticketsysteme
- Anonymisierung live („🟡 nur anonymisiert lesen“)
- freiwilliger Index pro Objekt mit Volltext- und semantischer Suche

## 15. Offene Punkte

Keine. Alle Grundsatzentscheidungen sind bestätigt. Die Reihenfolge der Umsetzung steht in [UMSETZUNG.md](UMSETZUNG.md).