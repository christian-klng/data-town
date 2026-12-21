# data-town – Konzept

Stand: 18.12.2026 · Status: Überarbeitung des Rechtemodells bestätigt und in M3a umgesetzt (siehe 8, „Überarbeitung“); Nextcloud bearbeiten bestätigt und in M4b umgesetzt (siehe 8, „Nextcloud bearbeiten“); Dateien über kurzlebige Adressen bestätigt am 18.12.2026, für M4c; jeder Connector mit Objekten und OAuth-Quellen (Notion, Miro, MS Teams) bestätigt am 18.12.2026, für M10 (siehe 5); sonst Konzept vollständig, alle Grundsatzentscheidungen und die Einzelfragen zu M3, M4, M5, M6, M7 und zur MCP-Spezifikation 2026-07-28 bestätigt; Anonymisierung zurückgestellt

## 1. Zweck und Abgrenzung

data-town steuert zentral, **was KI über MCP aus den Datenquellen des Unternehmens lesen und schreiben darf**, und protokolliert jeden Zugriff.

Nicht Teil der App:
- **Logins der Mitarbeiter direkt in die Dienste** (WordPress, Nextcloud, GitHub …). Die bleiben Sache des Kunden und seiner Dienste.
- **Kopien der Inhalte.** Die Quelle bleibt die maßgebliche Stelle. Die App speichert nur Konten, Zugänge, Regeln, die Struktur, für die Regeln gelten, und das Protokoll mit Kennungen (siehe 10). Inhalte ruft sie bei jeder Anfrage live ab und speichert sie nie, auch nicht als Index oder Zwischenspeicher (bestätigt am 21.12.2026). Je weniger Data Town speichert, desto kleiner ist der Schaden bei einem Ausfall oder Angriff.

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
| **Objekt** oder **Bereich** | Teil einer Quelle: Postfach/Ordner, Nextcloud-Ordner, Repository, Tabelle. Pro Bereich legt der Admin fest, was dort möglich ist |
| **Einstufung** | Schutzstufe eines Objekts (🟢 ⚪ 🟡 🔴) |
| **Aktion** | etwas, das ein MCP tun kann, z.B. „Mail lesen“, „Entwurf speichern“ |
| **MCP** | persönlicher Zugang eines Mitarbeiters für seinen KI-Client, mit eigenen Rechten |
| **Schreibziel** | Ort, an den ein MCP schreiben darf (Entwürfe-Ordner, Nextcloud-Ordner mit ✏️, Repo) |
| **Regel** | Sperr- oder Alarmregel aus dem Katalog, mit Aktionen bei Auslösung |

## 3. Rollen

| Rolle | Darf |
|---|---|
| **Admin** | alles verwalten, immer mit zweitem Faktor. Darf **die eigenen MCPs nicht freigeben**, das tut ein anderer Admin. Gibt es nur einen Admin, stimmt ein Prüfer zu. Gibt es auch keinen Prüfer, wird die Freigabe sichtbar markiert und geloggt. |
| **Prüfer** (Betriebsrat, DSB) | Regeln, Rechte und Protokoll lesen. Zweite Person, wenn die Anonymisierung einer Quelle ausgeschaltet wird (zurückgestellt, siehe 10). Ändert sonst nichts. |
| **Mitarbeiter** | „Meine MCPs“: Verbindungsadresse, eigene Rechte, **eigenes Log** (Transparenz, Auskunftsrecht nach DSGVO) |

## 4. Identität und Login

- **Eigene Konten:** Die App verwaltet ihre Nutzer selbst. Einen externen Login-Dienst (IdP) braucht es nicht.
- **Anlegen:** Admins legen Nutzer an (Name, E-Mail-Adresse, Rolle), eine Selbstregistrierung gibt es nicht. Die Person bekommt einen **Einladungslink** (7 Tage gültig, nur einmal nutzbar) und legt ihr Passwort selbst fest. Den Link gibt der Admin weiter, z.B. per E-Mail oder Chat. Ist der E-Mail-Versand eingerichtet (siehe 9), verschickt ihn die App auf Knopfdruck, ebenso den Link nach einer Konto-Rücksetzung.
- **Passwörter:** mindestens 12 Zeichen, gespeichert nur als Hash (scrypt). Nach 10 Fehlversuchen ist das Konto 15 Minuten gesperrt.
- **Zweiter Faktor:** über eine Authenticator-App (TOTP). Für Admins Pflicht und schon bei der ersten Anmeldung eingerichtet, für alle anderen freiwillig. Dazu gibt es 10 Wiederherstellungscodes.
- **Passwort vergessen oder Handy verloren:** Ein Admin setzt das Konto zurück (Passwort und zweiter Faktor) und gibt einen neuen Link weiter. Das eigene Konto setzt ein anderer Admin zurück. Alles wird protokolliert.
- **KI-Clients** verbinden sich per OAuth mit dem MCP-Endpunkt der App, wie es der MCP-Standard vorsieht. Die Person meldet sich dafür mit ihrem Konto an. Feste Tokens gibt es nicht.
- **Entscheidend ist die Person, nicht das KI-Tool:** Es gibt keine Liste erlaubter Clients. Den Namen des Clients protokolliert die App nur zur Information.
- **Wird ein Mitarbeiter in der App deaktiviert,** sind alle seine MCPs sofort gesperrt.

## 5. Datenquellen und Zugang

**Die Quellen sind erweiterbar.** Mailserver, Nextcloud und GitHub sind nur der Anfang, weitere Anbieter kommen laufend hinzu.

**Jeder Connector hat Objekte** (geändert am 18.12.2026, vorher „tiefe“ und „flache“ Connectors): Der Admin verwaltet alle Zugangsregeln in Data Town, Objekt für Objekt, auch bei Quellen, die selbst Freigaben kennen. Data Town muss deshalb die Objekte jeder Quelle kennen, Aufrufe darauf prüfen und Ergebnisse filtern. Eine Einstufung für eine ganze Quelle gibt es nicht.

**Jeder Connector liefert:**
1. ein Formular oder eine OAuth-Anmeldung für den Zugang,
2. eine Gesundheitsprüfung,
3. einen Aktionskatalog, in dem jede Aktion einer Stufe 👁 ✏️ ⚡ zugeordnet ist,
4. die Struktur für Synchronisierung und Einstufung,
5. Inhalte immer im **einheitlichen Dokument-Format**: Text plus Metadaten (Quelle, Objekt, Einstufung, ID).

**Zugangs-Modul:** Ein eigenes kleines Modul speichert die Zugangsdaten verschlüsselt, erneuert sie bei Bedarf und meldet Fehler an die Gesundheitsprüfung. **OAuth** erledigt es selbst, ohne externen Helfer (bestätigt am 18.12.2026): Anmeldung mit Code und PKCE, Tokens im Tresor, Erneuerung vor Ablauf. Erneuert wird pro Quelle nacheinander, weil manche Anbieter ein Refresh-Token nur einmal annehmen. Scheitert die Erneuerung, wird die Quelle 🔴 mit „Neu verbinden“.

Pro Quelle hält die App einen technischen Zugang im Tresor. Dieser Zugang ist **schon bei der Quelle selbst auf das Nötigste beschränkt**, die Regeln der App kommen obendrauf.

**Drei Zugangsmuster:**
- **A – zentral, im Namen eines Nutzers:** z.B. Dovecot-Master-User, Google-Dienstkonto mit Delegierung, Entra-App
- **B – zentral über ein technisches Konto:** z.B. GitHub App, Nextcloud-Konto, Datenbanknutzer
- **C – pro Nutzer, zentral verwahrt** (Notlösung): Der Mitarbeiter hinterlegt einmal ein App-Passwort, der Admin kann es widerrufen.

**Quellen in v1:**

| Quelle | Zugang | Hinweis |
|---|---|---|
| **Mailserver (IMAP)** | beides möglich, der Admin wählt beim Einrichten: A (zentraler Master-User, z.B. bei eigenem Dovecot) oder C (App-Passwort pro Mitarbeiter, z.B. bei gehostetem Mail) | IMAP kann nicht senden, dafür wäre SMTP nötig. Details siehe 8, „Mail und Nextcloud“ |
| **Nextcloud** | B: ein Nextcloud-Konto ohne Admin-Rechte (eigenes Konto für Data Town oder ein bestehendes). Data Town übernimmt alle Ordner, die dieses Konto sieht: eigene und mit ihm geteilte. | Was die KI davon lesen darf, regelt allein die Einstufung in Data Town (neue Ordner ⬜, also gesperrt). Dateien anderer Mitarbeiter sieht das Konto nur, wenn sie mit ihm geteilt sind. |
| **GitHub** | B: GitHub App, Repos einzeln ausgewählt. Installierbar in einer Organisation (empfohlen) oder in einem persönlichen Konto. | Rechte der App je nach Einstellung der Quelle (siehe 8). Für Pull Requests muss der Standard-Branch geschützt sein. |

**Kontozuordnung:** Für jeden Mitarbeiter speichert die App, welches Konto er in welcher Quelle hat (Postfach, GitHub-Nutzer …).
- **Automatisch über die E-Mail-Adresse** (bestätigt am 13.12.2026, statt Vorschlag mit Bestätigung): Gibt es bei der Mail-Quelle ein Postfach mit der E-Mail-Adresse der Person als Login, ist die Zuordnung sofort aktiv. Geprüft wird das mit einer echten Anmeldung: bei A mit dem Master-User für dieses Postfach, bei C mit dem App-Passwort, das die Person hinterlegt.
- Der Admin kann eine Zuordnung im Personen-Popup ändern (abweichender Login) oder entfernen. Jede Zuordnung, Änderung und Entfernung steht im Log.
- IMAP kann keine Postfächer auflisten. Pro Person gibt es deshalb genau die Postfächer aus der Kontozuordnung, dazu die gemeinsamen, die der Admin anlegt.
- In M4 nur für Mail. GitHub-Nutzer und Nextcloud-Konten folgen bei Bedarf.

**OAuth-Quellen: Notion, Miro, MS Teams** (bestätigt am 18.12.2026, für M10):
- **Grundsatz:** Auch hier legt der Admin in Data Town fest, was die KI darf, Objekt für Objekt. Die Freigabe beim Anbieter (bei Notion die geteilten Seiten, bei Miro das Team der App) ist nur das zweite Schloss.
- **Zugang B:** ein Konto pro Quelle. Der Admin meldet sich beim Anbinden einmal per OAuth an. Die OAuth-App registriert der Kunde selbst (siehe 12), das Formular nennt die Rückleitungs-Adresse.
- **Objekte:** bei Notion die geteilten Seiten und Datenbanken als Baum (Unterseiten erben, Einträge einer Datenbank gehören zur Datenbank), bei Miro die Boards, bei MS Teams die Teams mit ihren Kanälen.
- **Zuerst nur 👁:** Objekte auflisten, suchen (Treffer nur aus freigegebenen Objekten), lesen. ✏️ und ⚡ folgen einzeln.
- **Reihenfolge:** Notion, Miro, MS Teams. Teams braucht zum Lesen von Kanalnachrichten die Zustimmung eines Admins im Microsoft-Tenant (`ChannelMessage.Read.All`).
- **Gmail:** kein eigener Connector. Die Mail-Quelle funktioniert mit `imap.gmail.com` und einem Google-App-Passwort (Zugang C).
- **Verworfen:**
  - Nango (selbst gehostet): bringt nur die Anmeldung, kostet zwei Container pro Instanz, die Lizenz (ELv2) ist bei betreuten Instanzen eine Grauzone.
  - Composio: Die Zugänge lägen bei Composio, die eigene Umgebung (BYOC) gibt es nur für Enterprise auf Kubernetes.
  - MCP-Server der Anbieter durchreichen: Data Town kennt dann keine Objekte. Dazu erlaubt Miro nur eine MCP-Verbindung pro Person, und Werkzeuge können sich unangekündigt ändern.

## 6. Synchronisierung und Gesundheitsprüfung

- **Was:** nur die Struktur. Ordner, Postfächer, Repos, später Tabellen und Kanäle.
- **Wann:** stündlich, dazu ein Knopf „Jetzt synchronisieren“.
- **Neue Objekte:** ⬜ nicht eingestuft, also gesperrt, und der Admin bekommt einen Hinweis.
- **Verschwundene Objekte:** werden markiert und nach der Löschfrist des Logs (siehe 10) gelöscht, mit Einstufung und Rechten (geändert am 21.12.2026). Taucht ein Objekt vorher wieder auf, gelten Einstufung und Rechte weiter, danach ist es neu.
- **Keine Beschreibungen:** Freitext aus der Quelle, z.B. die Beschreibung eines Repos, wird nicht gespeichert.
- **Gesundheitsprüfung** im selben Durchgang, mit Ampel 🟢🟡🔴 pro Quelle:
  - erreichbar?
  - Zugang gültig?
  - Läuft ein Token oder Zertifikat bald ab?
  - Hat das technische Konto plötzlich **mehr** Rechte als vorgesehen?
- **Mail und Nextcloud** (bestätigt am 13.12.2026, streng wie bei GitHub):
  - 🔴: nicht erreichbar, Zugang ungültig, Zertifikat abgelaufen, Nextcloud-Konto ist Admin (mehr Rechte als vorgesehen).
  - Nextcloud prüft keine Schreibrechte (geändert am 16.12.2026): In eigenen Ordnern darf das Konto immer schreiben. „Nur lesen“ setzt data-town selbst durch, ohne ✏️ werden keine Schreibwerkzeuge angeboten.
  - 🟡: Zertifikat läuft in weniger als 14 Tagen ab; Entwürfe-Ordner fehlt oder ist nicht beschreibbar (nur bei ✏️); Papierkorb fehlt (nur bei ⚡); bei Nextcloud Versionen aus (ab ✏️, siehe 8); bei C fehlende oder ungültige App-Passwörter (mit Anzahl).
  - Bei Mail mit Master-User (A) lässt sich „mehr Rechte als vorgesehen“ nicht prüfen. Das steht als Hinweis im Zustand.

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
- **Vererbung und Vorschläge im Detail** (bestätigt am 13.12.2026):
  - Ein Unterordner erbt die Stufe seines Elternordners, bis ein Admin ihn selbst einstuft. Er kann auch wieder auf „erben“ zurückgesetzt werden.
  - **Neue Unterordner erben immer sofort**, auch bei heiklen Namen. So ist nicht jeder neue Mailordner gesperrt.
  - Passt der Name auf eine Liste heikler Begriffe (Gehalt, Lohn, Bewerbung, Kranken, Arzt, Gesundheit, Personal, Privat, Vertraulich, Betriebsrat, Kündigung, Abmahnung), schlägt die App 🔴 vor und gibt einen Hinweis. Namen wie Kunden, Kontakte, Bewerber schlagen 🟡 vor. Der Ordner bleibt bis zur Entscheidung mit der geerbten Stufe sichtbar.
  - Vorschläge stehen in der Einstufung mit „Übernehmen“. Entscheiden muss ein Admin.
  - Lockerer als der Elternordner geht, erzeugt aber eine Warnung.
  - Ein oberstes Objekt ohne eigene Stufe ist ⬜. Ausnahme: Ein persönliches Postfach bekommt beim Anlegen 🟡.
- **Die Einstufung ist eine Sperre** (geändert am 17.12.2026): ⬜ und 🔴 sperren einen Bereich ganz, 🟢 ⚪ 🟡 geben ihn frei. Was im Bereich möglich ist, regeln Bereich, Person und MCP (siehe 8).
- **Genau eine Stufe pro Objekt** (bestätigt am 13.12.2026). Es gibt keine weitere Stufe „vertraulich“ und keine Mehrfach-Klassen. Normale Firmendaten wie Verträge oder Belege sind ⚪, was die KI nie sehen darf, ist 🔴.
- **Farben in der Oberfläche:** 🟢 Grün, ⚪ Grau, 🟡 Gelb, 🔴 Rot, ⬜ grau umrandet mit Hinweis. Rot bedeutet überall „für die KI unsichtbar“. Objekte mit 🔴 erscheinen sichtbar, aber ausgegraut.
- **Nur auf der Seite „Einstufung“** (geändert am 17.12.2026): Stadtplan, Liste und Popups zeigen keine Einstufung mehr (keine Punkte, keine Spalte „Klassen“, kein Einstufen im Quellen-Popup). Eingestuft wird nur auf der Seite „Einstufung“. Der Hinweis „3 neu“ an Gebäuden bleibt. Ist ein Schalter wegen der Einstufung gesperrt, nennt der Tooltip den Grund.

## 8. Rechtemodell

**Vier Ebenen, jede schränkt nur weiter ein** (seit 17.12.2026): Quelle → Bereich → Person → MCP, dazu die Einstufung als Sperre (siehe „Überarbeitung“).

**Aktionen in drei Stufen:**
- 👁 **Lesen:** ändert nichts.
- ✏️ **Entwurf:** legt etwas ab, das ein Mensch prüft. Lässt sich rückgängig machen.
- ⚡ **Ausführen:** wirkt nach außen oder ist endgültig. **Standardmäßig gesperrt**, pro Quelle freischaltbar (bestätigt am 13.12.2026, siehe „✏️ und ⚡ bei GitHub“).

| Quelle | 👁 Lesen | ✏️ Entwurf | ⚡ Ausführen (standardmäßig gesperrt) |
|---|---|---|---|
| Mail | Ordner auflisten, Mails suchen, Mail lesen, Anhang lesen | Entwurf speichern, markieren, verschieben | Löschen (in den Papierkorb); später Senden (braucht SMTP) |
| Nextcloud | Ordner auflisten, Dateien suchen, Datei lesen | Datei anlegen (in Ordnern mit ✏️) | später: Überschreiben, Löschen, Verschieben, Freigabelink erstellen |
| GitHub | Repos auflisten, Code lesen, Issues/PRs lesen | Issue anlegen, kommentieren, Branch + Entwurfs-PR anlegen, auf Branches außer dem Standard-Branch pushen, Issues/PRs bearbeiten, schließen und wieder öffnen | PR mergen, auf den Standard-Branch pushen, Branch löschen, Kommentar löschen |

**Mitarbeiter-Ebene: Rechte pro Person auf Objekte** (bestätigt am 13.12.2026, ⚡ ergänzt am 13.12.2026):
- Pro Person und Objekt gibt es drei Schalter: 👁 Lesen, ✏️ Schreiben und ⚡ Ausführen.
- **Standardmäßig gesperrt:** Neue Personen und neue Objekte haben keinen Zugriff, bis ein Admin ihn gibt.
- Jede Stufe setzt die vorige voraus: Ohne Lesen kein Schreiben, ohne Schreiben kein Ausführen. Wer eine höhere Stufe einschaltet, schaltet die niedrigeren mit ein. Wer eine niedrigere ausschaltet, schaltet die höheren mit aus.
- Vergeben lässt sich nur, was der Bereich hergibt: Lesen nur bei freigegebener Einstufung (🟢 ⚪ 🟡), keine Stufe über der Grenze des Bereichs, Schreiben nur bei einem Schreibziel.
- Jede Änderung wirkt sofort auf alle MCPs der Person und steht einzeln im Log.
- **Eigene Rechte:** Einschränken darf jeder Admin selbst. Erweitern tut ein anderer Admin. Gibt es keinen, ist das Recht sichtbar markiert und geloggt.

**Wann eine Aktion erlaubt ist:**
- Eine Aktion ist nur erlaubt, wenn sie **auf allen Ebenen** erlaubt ist **und** das Objekt freigegeben ist (siehe „Überarbeitung“).
- Nicht erlaubte Aktionen werden der KI **gar nicht angeboten**.

**Schreibziele:** Geschrieben wird nur an feste Orte:
- Mail: Entwürfe-Ordner des Postfachs (neue Inhalte). Markieren, Verschieben und Löschen wirken auf Mails in Ordnern mit ✏️ bzw. ⚡.
- Nextcloud: jeder Ordner mit ✏️, nur neue Dateien (seit 17.12.2026, vorher nur die KI-Ablage)
- GitHub: das Repo selbst, wenn es freigegeben (🟢 ⚪ 🟡), nicht verschwunden und nicht archiviert ist. Pull Requests nur, wenn der Standard-Branch geschützt ist.

**✏️ und ⚡ bei GitHub** (bestätigt am 13.12.2026):
- **Werkzeuge ✏️:**
  - Issue anlegen (Titel und Text, ohne Labels, Zuständige, Meilenstein),
  - Kommentar an ein Issue oder einen PR,
  - Pull Request: legt in einem Schritt einen Branch `data-town/<kurzname>` vom Standard-Branch an, speichert die übergebenen Dateien als einen Commit und öffnet einen **Entwurfs-PR**,
  - auf einen bestehenden Branch pushen, nie auf den Standard-Branch,
  - Issue oder PR bearbeiten (Titel, Text), schließen und wieder öffnen.
- **Werkzeuge ⚡:** PR mergen, auf den Standard-Branch pushen, Branch löschen, Kommentar löschen. Issues löschen kann eine GitHub App nicht, das bleibt beim Repo-Admin.
- **Standard-Branch geschützt:** Das PR-Werkzeug lehnt ab, wenn der Standard-Branch weder Branch-Schutz noch Ruleset hat („Standard-Branch nicht geschützt“). Issues und Kommentare gehen trotzdem. Grund: Private Repos in einem kostenlosen persönlichen Konto lassen sich bei GitHub nicht schützen.
- **Einstellung pro Quelle (globale Ebene):** „Nur lesen“ (Standard), „Lesen + Entwürfe“ oder „Lesen + Entwürfe + Ausführen“.
  - Ab „Lesen + Entwürfe“ braucht die GitHub App zusätzlich `issues`, `pull_requests` und `contents` mit Schreibrecht. Neue Apps bekommen sie über das Manifest, für bestehende zeigt die App einen Hinweis mit Link: Rechte bei GitHub erweitern und die Installation bestätigen.
  - ⚡ einschalten braucht eine zweite Person, wie die Freigabe eines MCP (siehe 3).
  - Die Gesundheitsprüfung vergleicht mit der gewählten Einstellung. Eine Quelle auf „Nur lesen“ mit Schreibrechten bleibt 🔴 „Mehr Rechte als vorgesehen“.
- **Token pro Aufruf:** Für jeden Aufruf holt data-town ein Token mit genau den nötigen Rechten, gültig nur für das eine Repo. Werkzeuge zum Lesen bekommen ein Token, das nur lesen kann.
- **Grenze zwischen ✏️ und ⚡:** Branch und PR brauchen bei GitHub schon `contents` mit Schreibrecht, das technisch auch Pushes auf den Standard-Branch erlaubt. Die Grenze setzt deshalb data-town durch. Die zweite Sicherung liegt bei GitHub: Verlangt der Schutz des Standard-Branches ein Review, lehnt GitHub einen Merge durch die KI auch mit ⚡ ab.
- **Erkennbar, wer es veranlasst hat:** Bei GitHub erscheint alles unter dem Namen der App. data-town hängt deshalb an jeden Text eine Fußzeile: „Über Data Town erstellt für ‹Anzeigename› · MCP ‹Name›“.
- **Log:** Jeder Schreibvorgang steht mit Repo, Art und Kennung (Issue-Nummer, PR-Nummer, Branch) im Log, ohne Inhalt.

**Grundregel Postfächer:**
- Der MCP eines Mitarbeiters sieht nur dessen **eigenes Postfach**.
- Gemeinsame Postfächer (info@, rechnung@) gibt der Admin gezielt frei.
- Fremde persönliche Postfächer sind nie freigebbar.

**Mail und Nextcloud** (bestätigt am 13.12.2026):
- **Mail, Zugang:** In M4 kommen beide Zugangsarten. Beim Einrichten fragt die App Server, Port, Verschlüsselung (TLS oder STARTTLS), Zugangsart und die Einstellung der Quelle ab.
  - **A – Master-User:** Name und Passwort des Master-Users. Anmeldung standardmäßig per `AUTHENTICATE PLAIN` mit dem Postfach als authzid (RFC 4616), wahlweise in der Dovecot-Form „postfach*master“.
  - **C – App-Passwort pro Person:** Jede Person hinterlegt ihr App-Passwort selbst unter „Mein Konto“, verschlüsselt im Tresor. Der Admin kann es widerrufen. Gemeinsame Postfächer legt der Admin mit Login und Passwort an.
- **Mail, Objekte:** Das Postfach ist das oberste Objekt, seine Ordner sind Kinder. Rechte und Einstufung gelten nach unten (siehe 7 und „Verschachtelt“).
  - **Persönliches Postfach:** entsteht über die Kontozuordnung, gehört der Person und bekommt beim Anlegen 🟡. Rechte darauf kann nur die Inhaberin bekommen, der Admin schaltet sie. Ausnahmen für einzelne Ordner (z.B. „Privat“ → 🔴) setzt der Admin im Personen-Popup. Im Quellen-Popup und in der Einstufung stehen persönliche Postfächer nur als Anzahl.
  - **Gemeinsames Postfach** (info@, rechnung@): legt der Admin mit Login an, bei C mit Passwort. Es wird eingestuft wie jedes Objekt und an beliebige Personen vergeben.
- **Mail, Aktionen:**
  - 👁 Postfächer und Ordner auflisten, Mails suchen, Mail lesen, Anhang lesen. Anhänge in Text-Formaten kommen als Text, sonst nur Name, Typ und Größe. „Anhang lesen“ ist nicht Teil von „Nur lesen“.
  - ✏️ Entwurf speichern (neu oder als Antwort), nur im Entwürfe-Ordner des Postfachs und mit Fußzeile „Über Data Town erstellt für …“. Markieren (gelesen, Fahne). Verschieben nur zwischen Ordnern mit ✏️, nie in oder aus 🔴.
  - ⚡ Löschen: verschiebt die Mail in den Papierkorb des Postfachs. Freischalten wie bei GitHub mit zweiter Person.
  - **Senden gibt es nicht**, IMAP kann es nicht. Es kommt später über SMTP.
- **Nextcloud:**
  - **Zugang:** ein Nextcloud-Konto mit App-Passwort, über WebDAV. Anmelden geht mit Nutzer-ID oder E-Mail.
  - **Objekte** (geändert am 16.12.2026): alle Ordner, die das Konto sieht, also eigene und mit ihm geteilte (auch Gruppenordner), mit Unterordnern als Baum, bis 3 Ebenen tief. Sie kommen als ⬜ und sind gesperrt, bis ein Admin sie einstuft. Die Feinsteuerung liegt damit in data-town, nicht in den Freigaben der Nextcloud.
  - **Schreiben** (geändert am 17.12.2026): ✏️ legt eine neue Datei in einem Ordner mit ✏️ an, nie überschreibend: Bei gleichem Namen bekommt die Datei „(2)“. Der Ordner muss in der Nextcloud Anlegen erlauben, sonst ist ✏️ dort „nicht möglich“. Eine frühere KI-Ablage ist ein normaler Ordner, data-town legt sie nicht mehr an.
  - **Aktionen:** 👁 Ordner auflisten, Dateien suchen, Datei lesen. ✏️ Datei anlegen. Dazu die Aktionen aus „Nextcloud bearbeiten“ (unten); die Quelle geht damit bis ⚡, mit zweiter Person.
- **Nextcloud bearbeiten** (bestätigt am 18.12.2026, umgesetzt in M4b; Dateien über kurzlebige Adressen und Freigabelinks in M4c):
  - **Aktionen und Stufen** (bestätigt am 18.12.2026, ersetzt die Einteilung vom 17.12.2026, nach der Überschreiben ⚡ war):

    | Aktion | Stufe | Bedingung |
    |---|---|---|
    | Datei bearbeiten (Inhalt ersetzen) | ✏️ | nur, wenn in der Nextcloud Versionen aktiv sind, sonst „nicht möglich“ |
    | Datei umbenennen | ✏️ | |
    | Ordner anlegen | ✏️ | |
    | Ordner umbenennen | ✏️ | Rechte in data-town bleiben, Ordner werden an ihrer Nextcloud-ID erkannt |
    | Datei oder Ordner verschieben | ⚡ | kann ändern, wer die Daten sieht |
    | Datei oder Ordner löschen | ⚡ | nur in den Papierkorb der Nextcloud, nie endgültig |
    | Freigabelink erstellen | ⚡ | Einzelheiten offen |
    | Datei herunterladen (Kopie über kurzlebige Adresse) | 👁 | für alle Dateien, auch Office, PDF, Bilder |
    | Datei hochladen (über kurzlebige Adresse) | ✏️ | ersetzt nur mit Versionskennung oder legt neu an, nie überschreibend |

  - Begründung für ✏️ beim Bearbeiten: Die Versionen der Nextcloud machen jede Änderung rückgängig. Verschieben, Löschen und Freigabelinks bleiben ⚡ mit zweiter Person wie bei GitHub. „Global“ bietet für Nextcloud dann auch „Lesen + Entwürfe + Ausführen“.
  - Geteilte Ordner, die jemand anderes mit dem Konto geteilt hat, werden nie verschoben oder gelöscht (die Nextcloud würde nur die Freigabe entfernen). Nichts wird in einen 🔴-Ordner oder aus ihm heraus verschoben.
  - Zusätzlich zu den Rechten in data-town gilt, was die Nextcloud pro Datei und Ordner erlaubt (Ändern, Löschen, Umbenennen, Verschieben, Anlegen).
  - Umsetzung in zwei Schritten: erst Bearbeiten und Ordner, dann Herunterladen, Hochladen und Freigabelinks.
  - **Schutz vor fremden Änderungen** (bestätigt am 18.12.2026):
    - „Datei lesen“ liefert eine Versionskennung mit (ETag). Beim Bearbeiten gibt die KI sie zurück. Hat sich die Datei inzwischen geändert, lehnt data-town ab: „inzwischen geändert, bitte neu lesen“ (WebDAV `If-Match`).
    - Ist die Datei in der Nextcloud gesperrt (z.B. gerade in Nextcloud Office geöffnet), lehnt data-town ebenfalls ab.
    - **Textstelle ersetzen:** alter und neuer Text, der alte muss genau einmal vorkommen. Für die meisten Änderungen, auch bei großen Dateien.
    - **Ganze Datei ersetzen:** nur bei Dateien, die die KI vollständig lesen konnte. Beim Lesen gekürzte Dateien lassen sich nur stellenweise ändern.
  - **Voraussetzungen und Ampel** (bestätigt am 18.12.2026):
    - data-town prüft bei jeder Synchronisierung, ob in der Nextcloud Versionen und Papierkorb aktiv sind (Capabilities, ohne zusätzliche Rechte).
    - Versionen aus: „Datei bearbeiten“ ist überall „nicht möglich“ (Tooltip: „In der Nextcloud sind Versionen aus“). Steht „Global“ mindestens auf ✏️, wird die Verbindung 🟡. Neue Dateien anlegen geht weiter.
    - Papierkorb aus: „löschen“ ist „nicht möglich“, bei „Global“ auf ⚡ wird die Verbindung 🟡.
    - Die Hover-Karte der Verbindung weist einmal darauf hin, dass die Nextcloud alte Versionen nach ihren Regeln ausdünnt. data-town ändert keine Einstellung der Nextcloud.
    - Verbietet die Nextcloud eine Änderung an einer Datei oder einem Ordner (z.B. nur lesend geteilt), lehnt data-town mit diesem Grund ab. Die Ampel bleibt grün.
  - **Verschieben, Umbenennen, Löschen** (bestätigt am 18.12.2026):
    - Umbenennen braucht ✏️ auf dem Ordner, in dem die Datei liegt, bei einem Ordner ✏️ auf ihm selbst. Gibt es den neuen Namen schon, lehnt data-town ab.
    - Verschieben braucht ⚡ am alten Ort und ✏️ am Ziel. Am Ziel wird nichts überschrieben.
    - Nie lockerer: Das Ziel ist gleich oder strenger eingestuft, in der Reihenfolge 🟢 → ⚪ → 🟡. ⬜ und 🔴 sind nie Ziel.
    - Ein verschobener Ordner behält seine bisherige Einstufung als eigene. Rechte direkt auf dem Ordner bleiben, geerbte kommen danach vom neuen Ort.
    - Löschen braucht ⚡ auf dem Ordner, in dem die Datei liegt, bei einem Ordner ⚡ auf ihm selbst.
    - Im Log steht jede Änderung mit Bereich, Kennung der Datei (beim Verschieben auch Zielordner), Person und MCP, ohne Inhalt und Dateiname (siehe 10, „Nur Kennungen“).
  - **Kennzeichnung** (bestätigt am 18.12.2026):
    - Beim Bearbeiten bekommt die neue Version in der Nextcloud ein Label, z.B. „Data Town für ‹Person› · MCP ‹Name›“ (Versionen-Seitenleiste, ab Nextcloud 26; ältere Versionen nur im Log).
    - Keine Fußzeile beim Bearbeiten. Die Fußzeile bleibt bei neu angelegten md- und txt-Dateien.
    - Umbenennen, Verschieben und Löschen zeigt die Aktivität der Nextcloud unter dem Konto von data-town, für wen, steht im Log.
    - Verlässlich ist das Log: jede Änderung mit Person, MCP, Kennung und Art, ohne Inhalt.
  - **Dateien über kurzlebige Adressen** (bestätigt am 18.12.2026):
    - data-town wandelt keine Dateien um. Es regelt nur Zugriff und Sichtbarkeit. Die KI zieht sich eine Kopie, bearbeitet sie selbst (z.B. in ihrer Sandbox) und lädt sie wieder hoch. Das gilt für Office-Dateien wie für alle anderen.
    - Die KI holt sich die Adresse über den MCP. Download-Adresse: eine Datei, 5 Minuten, einmal einlösbar. Upload-Adresse: eine Datei oder ein Ziel-Ordner, 15 Minuten, einmal einlösbar.
    - Hochladen ersetzt eine Datei nur mit der Versionskennung vom Lesen oder legt eine neue an, nie überschreibend. Die Versionen der Nextcloud machen es rückgängig.
    - Beim Einlösen prüft data-town die Rechte erneut. Ist der MCP gesperrt oder der Not-Aus aktiv, gilt die Adresse nicht mehr.
    - Dateipfad und Adresse werden beim Einlösen gelöscht, sonst kurz nach Ablauf durch den Worker.
    - Erstellen und Einlösen stehen im Log, mit Person, MCP, Kennung der Datei, Größe und Prüfsumme.
    - Umsetzung (M4c): „Datei herunterladen“ ist eine eigene 👁-Aktion. Hochladen gehört zu den vorhandenen Aktionen „Datei anlegen“ (neue Datei) und „Datei bearbeiten“ (ersetzen, also nur mit Versionen), damit gelten deren Schalter im Bereich und in der Vorlage. Höchstgröße 50 MB.

**MCP-Ebene** (bestätigt am 13.12.2026):
- Ein MCP darf weniger als die Person, nie mehr. Er schränkt auf zwei Arten ein:
  - **Vorlage (wie):** welche Aktionen er nutzt. Hat die Person ✏️ auf einem Repo, ihr MCP aber „Nur lesen“, schreibt er dort nicht.
  - **Quellen (wo):** Standard ist „alle Quellen der Person“, wahlweise nur bestimmte Quellen.
  - **Bereiche (wo genau, seit 17.12.2026):** Standard ist „alles, was die Person darf“, wahlweise ein Baum mit 👁 ✏️ ⚡ pro Bereich, höchstens bis zum Recht der Person.
- **Vorlagen:**
  - **Nur lesen:** 👁 ohne „Anhang lesen“
  - **Lesen + Entwürfe:** 👁 + ✏️
  - **Lesen + Entwürfe + Ausführen:** 👁 + ✏️ + ⚡
  - **Benutzerdefiniert:** Häkchen pro Aktion aus dem Katalog, pro Quelle (nicht pro Quellen-Typ) und nach Stufe gruppiert
- **Ändern:**
  - Einschränken darf jeder Admin sofort.
  - Wer den eigenen MCP erweitert, braucht eine zweite Person, wie bei der Freigabe (siehe 3). Bis dahin gilt die bisherige Vorlage weiter.
  - Ein MCP mit ⚡ braucht immer die Freigabe durch eine zweite Person, auch wenn ein Admin ihn für jemand anderen anlegt.
  - Änderungen wirken beim nächsten Aufruf.
- **Nur anbieten, was geht:** Ein Werkzeug bekommt die KI nur, wenn seine Aktion auf mindestens einem Bereich auf allen Ebenen erlaubt ist. Bei jedem Aufruf wird die Aktion auf dem Objekt zusätzlich einzeln geprüft.
- **Ansicht „effektive Rechte“:**
  - Knopf „Rechte ansehen“ in jeder MCP-Zeile des Personen-Popups.
  - Zeigt pro Objekt 👁 ✏️ ⚡. Bei jedem gesperrten Feld steht die Ebene, die sperrt: Not-Aus, Einstufung, Quelle, Bereich, Person, Vorlage, MCP-Quellen, MCP-Bereiche.
  - Darunter die Werkzeuge, genau so, wie die KI sie sieht.
  - Gerechnet wird mit derselben Funktion wie am MCP-Endpunkt, damit Anzeige und Wirklichkeit nie auseinanderlaufen.
  - Sichtbar für Admins und Prüfer, für Mitarbeiter bei den eigenen MCPs.

**Viele, verschachtelte und persönliche Objekte** (bestätigt am 13.12.2026):
- **Viele:**
  - Listen mit mehr als etwa 10 Objekten bekommen eine Suche.
  - Neue ⬜-Objekte stehen oben, mit dem Hinweis „einstufen“.
  - Übersichten zeigen ab etwa 12 Objekten einen Anteil statt einzelner Felder, z.B. „4 von 80“.
- **Verschachtelt:**
  - Objekte kennen ihr Elternobjekt und werden als Baum gezeigt.
  - Ein Recht auf einen Ordner gilt für alles darunter.
  - Eine Ausnahme weiter unten ist möglich und wird markiert, wie bei der Vererbung der Einstufung.
- **Persönlich (Postfächer):**
  - Ein Objekt kann einer Person gehören.
  - In der Ansicht einer Person erscheinen nur ihr eigenes Postfach (laut Kontozuordnung) und die gemeinsamen Postfächer.
  - Fremde persönliche Postfächer erscheinen dort nie. In der Gesamtansicht stehen sie nur gesammelt als Anzahl.

**Zwei getrennte Hebel** (bestätigt am 13.12.2026):
- **Was:** pro Person und Objekt die Schalter 👁, ✏️ und ⚡ (Mitarbeiter-Ebene).
- **Wie:** welche Aktionen innerhalb von 👁, ✏️ und ⚡ erlaubt sind, regelt die Vorlage des MCP, z.B. „Nur lesen“ ohne „Anhang lesen“.
- Einzelne Aktionen pro Bereich gibt es nur auf Admin-Ebene (seit 17.12.2026, siehe „Überarbeitung“). Bereiche sind immer echte Objekte der Quelle (Ordner, Postfächer, Repos), nie Aktionen wie „Anhänge“.

**Überarbeitung** (bestätigt am 17.12.2026, umgesetzt in M3a; die Punkte oben sind angepasst):
- **Ziel:** Eine Quelle besteht aus Bereichen (Ordner, Repos, Tabellen; bei einer API ohne Objekte genau ein Bereich „ganze Quelle“). Jeder Connector nennt seine Aktionen. Der Admin legt pro Bereich fest, welche davon möglich sind (lesen, Entwürfe, schreiben, weitere je nach API). Pro Person wird das weiter eingegrenzt, pro MCP noch einmal. Keine Ebene erweitert die darüber. Festgelegt wird das direkt im Quellen-Popup.
- **Einstufung bleibt Sperre** (bestätigt am 17.12.2026): ⬜ und 🔴 sperren einen Bereich für die KI, egal welche Rechte darauf vergeben sind. 🟢 ⚪ 🟡 geben ihn frei. Die Einstufung steht neben den Rechten pro Bereich, nicht an ihrer Stelle.
- **Einstellung der Quelle bleibt oberste Grenze** (bestätigt am 17.12.2026): „Nur lesen“, „Lesen + Entwürfe“ oder „Lesen + Entwürfe + Ausführen“ gilt weiter pro Quelle, mit den Rechten der GitHub App, der Gesundheitsprüfung und der Freigabe von ⚡ durch eine zweite Person. Darunter grenzt der Admin pro Bereich weiter ein. Bereiche erben die Einstellung der Quelle bzw. ihres Elternbereichs, bis der Admin sie enger setzt. Kette: Quelle → Bereich → Person → MCP, dazu die Einstufung als Sperre.
- **Personen bekommen standardmäßig nichts** (bestätigt am 17.12.2026, wie bisher): Neue Personen und neue Bereiche haben keinen Zugriff, bis ein Admin ihn gibt. Vergeben lässt sich nur, was der Bereich erlaubt, alles darüber ist „nicht möglich“. Rechte vererben sich nach unten.
- **Nextcloud: jeder Ordner mit ✏️ ist Schreibziel** (bestätigt am 17.12.2026):
  - ✏️ legt eine neue Datei in diesem Ordner an, nie überschreibend: Bei gleichem Namen bekommt die Datei „(2)“.
  - ⚡ Überschreiben, Löschen (in den Papierkorb der Nextcloud) und Verschieben, standardmäßig gesperrt und mit zweiter Person wie bei GitHub. Kommt in einem späteren Schritt. (Geändert am 18.12.2026: Bearbeiten ist ✏️, siehe „Nextcloud bearbeiten“.)
  - Die KI-Ablage ist kein Sonderobjekt mehr, sondern ein normaler Ordner. Den Unterordner pro Person gibt es nicht mehr.
  - In der Nextcloud erscheint das Konto von Data Town. Für wen geschrieben wurde, steht im Log (Ordner, Kennung der Datei, Person, MCP), ohne Inhalt.
  - Mail bleibt wie bisher: Entwürfe nur im Entwürfe-Ordner des Postfachs, Markieren und Verschieben in Ordnern mit ✏️.
- **MCP grenzt auch pro Bereich ein** (bestätigt am 17.12.2026):
  - Zusätzlich zu Quellen und Aktionen hat ein MCP eine Auswahl der Bereiche, mit demselben Baum und denselben Schaltern 👁 ✏️ ⚡ wie die Person. Standard: alles, was die Person darf.
  - Die Häkchen für Aktionen („Benutzerdefiniert“) gelten pro Quelle, nicht mehr pro Quellen-Typ.
  - Einschränken geht sofort, Erweitern des eigenen MCP braucht wie bisher eine zweite Person.
  - Bearbeitet wird im Editor des MCP (Personen-Popup, Reiter „MCPs“).
- **Einzelne Aktionen pro Bereich nur auf Admin-Ebene** (bestätigt am 17.12.2026):
  - Im Quellen-Popup lässt sich die Zeile eines Bereichs aufklappen. Darunter stehen alle Aktionen des Connectors, gruppiert nach 👁 ✏️ ⚡, jede einzeln abschaltbar. Standard: alle Aktionen der Stufe. Die Auswahl vererbt sich nach unten.
  - Eine Quelle ohne Objekte (z.B. eine Buchhaltungs-API) hat genau einen Bereich „ganze Quelle“ mit ihren Aktionen.
  - Personen bekommen pro Bereich nur 👁 ✏️ ⚡. Einzelne Aktionen pro Person lassen sich später nachrüsten.
  - MCPs: einzelne Aktionen pro Quelle und 👁 ✏️ ⚡ pro Bereich (siehe oben).
  - Die Regel „Eine Auswahl einzelner Aktionen pro Objekt gibt es nicht“ (oben, „Zwei getrennte Hebel“) gilt damit nur noch für Personen und MCPs.
- **Eine Aktion ist erlaubt,** wenn der Bereich nicht gesperrt ist (Einstufung), die Quelle die Stufe hergibt, der Admin sie im Bereich erlaubt, die Person die Stufe hat, der MCP die Aktion in der Quelle und die Stufe im Bereich hat und kein Not-Aus greift.
- **Umsetzung** (M3a, 17.12.2026):
  - Die Grenze eines Bereichs erbt vom nächsten Elternbereich mit eigener Grenze, sonst von der Quelle. Sie liegt nie über der Einstellung der Quelle. Eine eigene Grenze ersetzt die geerbte samt abgeschalteten Aktionen. Zurück-Pfeil: wieder erben.
  - Ohne gewählte Person zeigt das Quellen-Popup Admins und Prüfern die Grenzen der Bereiche, Admins können sie ändern.
  - Wird die Grenze enger als ein vergebenes Recht, bleibt das Recht gespeichert, wirkt aber nur bis zur Grenze. Wird sie wieder weiter, wirkt es wieder.
  - Ein Bereich mit „nichts“ ist für die KI und für Mitarbeiter unsichtbar, wie 🔴.
  - **Noch offen:** der Bereich „ganze Quelle“ für Quellen ohne Objekte. Er kommt mit dem ersten solchen Connector, bisher haben alle Quellen Objekte.

## 9. Regeln und Workflows

**Aufbau einer Regel:**
- Eine Regel besteht aus Auslöser, Bedingung und Aktion(en).
- Sie gilt global, pro Mitarbeiter oder pro MCP.
- Es gibt einen festen Katalog zum An- und Ausschalten mit anpassbaren Werten. Eigene Regeln kommen später.

| Regel | Art | Standard-Aktion |
|---|---|---|
| Höchstens X Datensätze pro Abfrage | Sperre (vor der Abfrage) | kürzen |
| Höchstens X Schreibvorgänge pro Stunde | Sperre | blockieren |
| Zugriff nur zu Arbeitszeiten | Sperre | blockieren |
| Nur aus bestimmten Netzen (pro MCP) | Sperre | blockieren |
| Ungewöhnlich viele Abfragen | Alarm (danach/regelmäßig) | E-Mail an Admin |
| Viele Abfragen auf 🟡 Daten | Alarm | E-Mail + Aufgabe |
| Mehrere fehlgeschlagene Logins | Alarm | E-Mail, MCP deaktivieren |
| Quelle steht auf 🔴 | Alarm | E-Mail, ggf. SMS |

**Sperrregeln** (bestätigt am 13.12.2026):
- **Höchstens X Datensätze pro Abfrage: kürzen statt blockieren.**
  - Vor der Abfrage wird der Parameter `limit` des Werkzeugs auf höchstens X gesetzt.
  - Liefert die Quelle trotzdem mehr, gehen nur X Einträge an die KI, mit dem Hinweis „Gekürzt auf X von N Einträgen (Regel)“. Im Log steht „durch Regel gekürzt“.
  - Grund: Eine Sperre nach der Abfrage hätte die Daten schon abgerufen und der KI gar nichts gegeben.
- **Höchstens X Schreibvorgänge pro Stunde und MCP:**
  - ✏️ und ⚡ zählen gemeinsam, über die letzten 60 Minuten aus dem Log.
  - Ist die Grenze erreicht, wird blockiert. Die KI erfährt, ab wann es wieder geht.
- **Zugriff nur zu Arbeitszeiten:**
  - Wochentage und Uhrzeit (z.B. Mo–Fr 07:00–19:00) in der Zeitzone der Instanz, Standard Europe/Berlin.
  - Außerhalb sind alle Aufrufe gesperrt, auch das Lesen. Feiertage kommen später.
- **Nur aus bestimmten Netzen** (bestätigt am 21.12.2026):
  - Pro MCP trägt der Admin feste Adressen oder Netze ein (IPv4 und IPv6, z.B. `203.0.113.0/24`). Leer heißt von überall, das ist der Standard. Eine globale Einstellung gibt es nicht.
  - Aus anderen Netzen ist der ganze MCP gesperrt, auch die Werkzeugliste und das Einlösen von Datei-Adressen. Der Client erfährt den Grund und die gesehene Adresse.
  - Im Log stehen abgelehnte Aufrufe mit gültigem Token, ohne die Adresse.
  - Es zählt die Adresse, von der das KI-Werkzeug aufruft: bei lokalen Werkzeugen der Anschluss des Nutzers, bei Cloud-Werkzeugen der Anbieter. Sinnvoll ist die Regel also mit fester Firmen-IP oder VPN und lokalen Werkzeugen.
  - Vertraut wird nur dem direkt vorgeschalteten Proxy (Traefik). Steht davor noch ein Proxy oder CDN, sieht Data Town dessen Adresse.
  - Die Regel ist eine zweite Hürde und ersetzt die Anmeldung nicht: Wer im selben Netz sitzt, hat dieselbe Adresse.
- **Ebenen:** Die globalen Werte gelten für alle. Pro MCP gibt es eine Abweichung, aber nur strenger (kleinere Grenzen, engere Zeiten). Es gilt der strengste Wert. Eine Stufe pro Mitarbeiter kommt bei Bedarf mit den Alarmregeln (M5).
- **Einstellen:** auf der Seite „Regeln“ (siehe 14), die Abweichung pro MCP in seiner Zeile im Personen-Popup. Jede Änderung steht im Log. Eine zweite Person braucht es nicht, weil Prüfer jede Änderung sehen.
- **Der KI wird der Grund genannt,** z.B. „außerhalb der Arbeitszeit“. Anders als bei gesperrten Objekten, deren Existenz verborgen bleibt, würde sie es sonst immer wieder versuchen.

**Alarmregeln: Auswertung** (bestätigt am 13.12.2026):
- **Takt:** Der Worker prüft die Alarmregeln jede Minute, getrennt von der Synchronisierung. Ein Alarm kommt höchstens etwa eine Minute nach dem Ereignis. Einen einstellbaren Takt gibt es nicht.
- **Grundlage ist das Log:** MCP-Aufrufe, fehlgeschlagene Logins (`login.failed`) und der Zustand der Quellen. Der Web-Prozess zählt nichts zusätzlich, der MCP-Endpunkt wird nicht langsamer.
- **Abfrage** heißt: jeder Werkzeug-Aufruf eines MCP, erlaubt oder blockiert. Verbinden und Token-Erneuerung zählen nicht.
- **Zeitfenster:** gleitend über die letzte Stunde, bei fehlgeschlagenen Logins über 15 Minuten.
- **Keine Alarmflut:** Pro Regel und Betroffenem (MCP, Person oder Quelle) gibt es höchstens einen Alarm in 24 Stunden. Bei „Quelle steht auf 🔴“ zählt der Wechsel auf 🔴. Wird die Quelle wieder 🟢 oder 🟡, geht eine kurze Entwarnung per E-Mail raus, ohne SMS.
- **Nachvollziehbar:** Jeder ausgelöste Alarm steht im Log als Ereignis des Systems, mit Regel, Betroffenem, gemessenem Wert, Schwelle und den ausgeführten Aktionen, auch wenn eine E-Mail oder SMS gescheitert ist (mit Grund).

**Alarmregeln im Detail** (bestätigt am 13.12.2026):

| Regel | Bezug | Löst aus, wenn | Standard-Aktion |
|---|---|---|---|
| Ungewöhnlich viele Abfragen | MCP | in der letzten Stunde mehr als 5× sein Durchschnitt **und** mindestens 100 Abfragen | E-Mail |
| Viele Abfragen auf 🟡 Daten | MCP | mehr als 100 Abfragen auf 🟡-Objekte in der letzten Stunde | E-Mail + Aufgabe |
| Mehrere fehlgeschlagene Logins | Konto | 5 Fehlversuche in 15 Minuten | E-Mail + MCPs deaktivieren |
| Quelle steht auf 🔴 | Quelle | Wechsel der Ampel auf 🔴 | E-Mail + SMS |

- **Durchschnitt:** über die Stunden der letzten 14 Tage, in denen der MCP mindestens eine Abfrage hatte. Nächte und Wochenenden drücken ihn so nicht. Die Untergrenze von 100 verhindert Alarme bei neuen und selten genutzten MCPs.
- **🟡** zählt mit geerbter Stufe. Das **eigene persönliche Postfach** zählt nicht mit, sonst löst jeder Alarm aus, der seine eigenen Mails bearbeitet. Gemeinsame Postfächer und andere 🟡-Objekte zählen.
- **Fehlversuche:** falsches Passwort und falscher Code des zweiten Faktors, beim Login in die App wie beim Verbinden eines KI-Clients (derselbe Login). Unbekannte E-Mail-Adressen betreffen kein Konto und zählen nicht. Die Kontosperre nach 10 Fehlversuchen (siehe 4) bleibt unabhängig davon.
- **Quelle auf 🔴:** jeder Wechsel auf 🔴, auch durch einen Zugangsfehler während eines MCP-Aufrufs und bei einer neu angebundenen Quelle. Eine Quelle im Not-Aus wird nicht geprüft und löst nichts aus. 🟡 löst keinen Alarm aus.
- **SMS-Rückfall ohne Doppel:** Fällt die SMS auf E-Mail zurück und schickt die Regel ohnehin eine E-Mail, geht nur eine raus.
- Alle vier Regeln sind standardmäßig eingeschaltet.

**Alarmregeln einstellen** (bestätigt am 13.12.2026):
- **Ort:** Block „Alarmregeln“ auf der Seite „Regeln“ unter den Sperrregeln. Admins bedienen, Prüfer lesen (siehe 14).
- **Pro Regel:** Schalter An/Aus, die Werte (Schwelle, Faktor, Untergrenze, Zeitfenster bei Logins) und die Aktionen als Häkchen: E-Mail, SMS, Aufgabe, MCPs sperren. „MCPs sperren“ gibt es nur bei den Regeln zu MCP und Konto, nicht bei „Quelle steht auf 🔴“: Eine Quelle stoppt nur der Not-Aus. Mindestens ein Häkchen ist Pflicht, sonst wird die Regel ausgeschaltet.
- **Ebenen:** Die globalen Werte gelten für alle. Bei den beiden MCP-Regeln gibt es in der MCP-Zeile eine Abweichung: eigene Schwelle oder „für diesen MCP aus“. **Anders als bei den Sperrregeln darf sie auch lockerer sein** (z.B. für einen Automatisierungs-MCP, der viel liest), weil ein Alarm nichts blockiert und Dauer-Fehlalarme ignoriert würden. Abweichungen sind im Log, auf der Seite „Regeln“ und in „Rechte ansehen“ sichtbar.
- **Pro Mitarbeiter** gibt es vorerst keine eigene Stufe, die Login-Regel betrifft ohnehin das Konto.
- **Ändern:** jeder Admin, ohne zweite Person, jede Änderung im Log, wie bei den Sperrregeln.

**Mögliche Aktionen:**
- E-Mail
- SMS
- MCP oder Mitarbeiter deaktivieren
- Aufgabe anlegen (in einer einfachen Aufgabenliste in der App)

**Automatisch Deaktiviertes** kann nur ein Admin wieder einschalten, und das wird geloggt.

**Deaktivieren und Wiedereinschalten** (bestätigt am 13.12.2026):
- **MCP deaktivieren** heißt: Der MCP wird über das bestehende „Sperren“ gesperrt, mit dem Vermerk „automatisch gesperrt durch Regel ‹Name›“. Bei MCP-Regeln trifft es diesen MCP, bei der Login-Regel alle aktiven MCPs der Person. MCPs, die auf Freigabe warten, bleiben unberührt.
- **Mitarbeiter deaktivieren** heißt ebenfalls: alle MCPs der Person sperren. Das Konto bleibt aktiv, damit die Person nicht aus der App ausgesperrt ist. Gegen Passwort-Raten gibt es die Kontosperre (siehe 4).
- **Verbindungen bleiben bestehen**, Tokens werden nicht widerrufen. Die KI wird abgelehnt, bis der MCP wieder eingeschaltet ist, danach geht es ohne neues Verbinden weiter.
- **Regeln lösen nie den Not-Aus aus**, der bleibt das Werkzeug der Admins.
- **Jede automatische Sperre legt eine Aufgabe an**, auch ohne die Aktion „Aufgabe“ in der Regel.
- **Wiedereinschalten:** nur ein Admin, mit Pflicht-Begründung, aus der Aufgabe oder in der MCP-Zeile. Es gelten die Regeln der Freigabe: Den eigenen MCP und jeden mit ⚡ gibt eine zweite Person frei, ohne zweite Person wird es markiert und geloggt (siehe 3). So schaltet niemand mit einem übernommenen Admin-Konto die eigenen gesperrten MCPs wieder ein.
- **Oberfläche:** Die MCP-Zeile zeigt „gesperrt (Regel ‹Name›)“, der Haus-Chip „gesperrt“.

**Benachrichtigungen:**
- **E-Mail:** Die App verschickt über den SMTP-Server des Kunden. Er wird im Einrichtungsassistenten eingetragen, es gibt eine Test-Mail-Funktion.
- **SMS:**
  - optional, über einen SMS-Anbieter mit EU-Sitz (z.B. seven.io) mit dem eigenen Konto des Kunden,
  - hinter einer kleinen Anbieter-Schnittstelle, sodass weitere Anbieter leicht dazukommen,
  - ohne SMS-Konto fallen SMS-Aktionen auf E-Mail zurück.
- **Empfänger und Inhalt** (bestätigt am 13.12.2026):
  - **Alarme** gehen an alle aktiven Admins (E-Mail-Adresse des Kontos), wahlweise zusätzlich an eine Sammeladresse aus den Benachrichtigungs-Einstellungen.
  - **Prüfer** bekommen keine Alarm-Mails. Sie sehen Alarme, Aufgaben und Sperren in der App. Mails bekommen sie nur, wenn sie handeln müssen oder eine Kontrolle umgangen wurde (siehe 10, „Prüfer-Ansicht“).
  - **Die betroffene Person** bekommt eine eigene kurze Mail, wenn ihr MCP automatisch gesperrt wird: „Ihr MCP ‹Name› wurde durch die Regel ‹Name› gesperrt. Ein Admin prüft das.“ Bei Alarmen ohne Sperre nicht.
  - **Inhalt:** Betreff „[Data Town] Alarm: ‹Regel›“. Im Text Regel, Zeitpunkt, Betroffener (Person und MCP bzw. Quelle mit Namen), gemessener Wert und Schwelle, ausgeführte Aktionen, Link zur Aufgabe bzw. zum Protokoll.
  - **Nie in der Mail:** Inhalte, Objektnamen, Parameter. Details gibt es nur nach der Anmeldung in der App.
  - **Form:** nur Text, auf Deutsch.
  - **Entwarnung** einer Quelle an dieselben Empfänger, Betreff „[Data Town] Entwarnung: ‹Quelle›“.
- **E-Mail-Versand einrichten** (bestätigt am 13.12.2026):
  - **Ort:** Block „Benachrichtigungen“ auf der Seite „Regeln“ (E-Mail, SMS, Sammeladresse). Admins bedienen, Prüfer sehen nur, ob etwas eingerichtet ist. Im Einrichtungsassistenten zusätzlich ein überspringbarer Schritt „E-Mail-Versand“ nach dem ersten Admin, mit demselben Formular.
  - **Felder:** Server, Port, Verschlüsselung (TLS oder STARTTLS; ohne Verschlüsselung nur über die Schnittstelle für lokale Testserver, wie bei IMAP), wahlweise Benutzer und Passwort (im Tresor), Absender-Adresse und -Name (Standard „Data Town“).
  - **Prüfung beim Speichern:** Verbindung und Anmeldung, gültiges Zertifikat. Schlägt sie fehl, wird nicht gespeichert und der Grund genannt.
  - **Test-Mail:** Knopf „Test-Mail senden“ an die eigene Adresse des Admins, keine frei wählbare Adresse. Das Ergebnis („angenommen“ oder die Fehlermeldung des Servers) erscheint sofort und steht im Log.
  - **Postausgang:** Mails gehen über eine Warteschlange in der Datenbank, die der Worker abarbeitet. 3 Versuche (sofort, nach 1 und nach 5 Minuten), danach gescheitert mit Grund im Log. Die Test-Mail geht direkt raus.
  - **Ohne E-Mail-Versand** laufen Alarme trotzdem (Aufgabe, Sperre, Log). Die Mail steht im Log als „nicht gesendet: kein E-Mail-Versand eingerichtet“, die Seite „Regeln“ zeigt einen gelben Hinweis.
  - **Einladungen und Konto-Rücksetzung:** Ist E-Mail eingerichtet, gibt es neben dem Link einen Knopf „Per E-Mail senden“. Der Link bleibt kopierbar (siehe 4).
  - **Technik:** nodemailer.
- **SMS im Detail** (bestätigt am 13.12.2026):
  - **Anbieter:** in M5 nur seven.io, hinter der Schnittstelle „SMS senden“. Einrichten im Block „Benachrichtigungen“ mit API-Schlüssel (im Tresor) und Absenderkennung (höchstens 11 Zeichen, Standard „DataTown“). Beim Speichern prüft eine Abfrage des Kontostands den Schlüssel, ohne Kosten. Test-SMS an die eigene Handynummer des Admins, Ergebnis sofort und im Log.
  - **Telefonnummern:** freiwilliges Feld „Handynummer für Alarme“ unter „Mein Konto“ (Format `+49…`), nur von der Person selbst eingetragen. SMS bekommen nur aktive Admins mit Handynummer.
  - **Rückfall auf E-Mail:** kein SMS-Konto eingerichtet, Versand nach 3 Versuchen gescheitert, oder der Admin hat keine Handynummer (dann für diesen Admin). Keine doppelte Mail, wenn die Regel ohnehin mailt.
  - **Inhalt:** Regelname und bei Quellen deren Name, nie Namen von Personen, z.B. „Data Town: Quelle ‹Name› steht auf Rot. Details in der App.“
  - **Kostenbremse:** höchstens 20 SMS pro Tag und Instanz, danach E-Mail mit dem Hinweis „SMS-Tageslimit erreicht“.
  - SMS laufen über denselben Postausgang wie Mails. Standardmäßig hat nur „Quelle steht auf 🔴“ das Häkchen SMS.

**Aufgabenliste** (bestätigt am 13.12.2026):
- **Ort:** Eintrag „Aufgaben“ in der Navigation mit der Zahl der offenen Aufgaben. Admins bedienen, Prüfer lesen, Mitarbeiter sehen sie nicht (siehe 14).
- **Entstehen** nur automatisch durch Regeln, von Hand anlegen gibt es in M5 nicht.
- **Inhalt:** Titel aus Regel und Betroffenem (z.B. „Viele Abfragen auf 🟡: MCP ‹Name› (‹Person›)“), Zeitpunkt, gemessener Wert und Schwelle, Links zum Betroffenen (Personen- oder Quellen-Popup) und zum Protokoll, gefiltert auf MCP und Zeitraum. Bei einer Sperre der Knopf „MCP wieder einschalten“ mit Begründung und den Regeln der Freigabe.
- **Keine Doppel:** Gibt es zu Regel und Betroffenem eine offene Aufgabe, bekommt sie bei einem erneuten Alarm den Vermerk „erneut ausgelöst am …“ statt einer neuen Aufgabe.
- **Status:** offen oder erledigt. Erledigen braucht eine kurze Notiz. Keine Zuweisung, alle Admins sehen alle Aufgaben. Erledigen geht auch, wenn der MCP gesperrt bleibt; die Aufgabe zeigt das.
- **Liste:** offene oben, darunter erledigte mit Notiz, wer und wann. Filter „offen“ oder „alle“.
- **Log:** Anlegen (System), „erneut ausgelöst“ und Erledigen stehen im Log. Erledigte Aufgaben bleiben erhalten, ihre Löschung regelt die Löschfrist (M6).

**Standardwerte** (jeder Kunde kann sie ändern):

| Einstellung | Standard |
|---|---|
| Höchstens Datensätze pro Abfrage | 100 |
| Höchstens Schreibvorgänge pro Stunde und MCP | 20 |
| „Ungewöhnlich viele Abfragen“ | mehr als 5× der Durchschnitt der letzten 14 Tage, mindestens 100 pro Stunde |
| „Viele Abfragen auf 🟡 Daten“ | mehr als 100 pro Stunde und MCP |
| Fehlgeschlagene Logins bis zur Sperre | 5 in 15 Minuten |
| Zugriff nur zu Arbeitszeiten | aus |
| Löschfrist des Logs | 90 Tage, wird in der Betriebsvereinbarung festgelegt |

## 10. Logging und Mitbestimmung

**Was protokolliert wird:**
- Logins in die App und Verbindungen der MCPs
- jeder MCP-Aufruf: wer, welcher MCP, welche Aktion, welches Objekt, Kennung in der Quelle, Anzahl Ergebnisse, erlaubt oder von welcher Regel blockiert
- Schreibvorgänge: Ziel und Kennung des Entwurfs
- Änderungen durch Admins: Rechte, Regeln, Einstufungen, Quellen
- Ein- und Ausschalten der Anonymisierung einer Quelle (sobald es sie gibt, siehe unten)

**Was nicht protokolliert wird:** die Inhalte der Ergebnisse, Suchbegriffe, Dateipfade, Dateinamen und Meldungen der Quelle.

**Nur Kennungen** (bestätigt am 21.12.2026): Je weniger Data Town speichert, desto kleiner ist der Schaden bei einem Ausfall oder Angriff.
- Im Log stehen der eingestufte Bereich (z.B. der Ordner, für den Rechte gelten) und die Kennung, unter der die Quelle den Eintrag führt: Datei-ID der Nextcloud, UID einer Mail, Nummer eines Issues, SHA einer Datei bei GitHub, ID einer Seite oder eines Boards.
- Über die Kennung lässt sich in der Quelle nachsehen, worum es ging, solange es den Eintrag dort noch gibt und man dort Zugriff hat.
- Von den Parametern bleiben nur Zahlen, Ja/Nein und feste Auswahlwerte. Freier Text fällt immer weg.
- Bei Listen und Suchen stehen nur Bereich bzw. Zahl der durchsuchten Bereiche und Anzahl der Ergebnisse im Log.
- Fragt die KI nach etwas Unbekanntem, steht nur „Objekt unbekannt“ im Log, nicht der gefragte Name.
- Ältere Einträge lassen sich nicht ändern, sie verschwinden mit der Löschfrist.

**Wie protokolliert wird:**
- Das Log ist **nur erweiterbar**, Einträge lassen sich nachträglich nicht ändern.
- Die **Löschfrist** ist einstellbar und wird in der Betriebsvereinbarung festgelegt.

**Löschfrist im Detail** (bestätigt am 13.12.2026):
- **Frist in Tagen, gelöscht wird monatsweise:** Ein Monat wird ganz gelöscht, sobald sein letzter Tag länger als die Frist zurückliegt. Bei 90 Tagen bleibt ein Eintrag mindestens 90 Tage und höchstens etwa 4 Monate. So steht es auch auf der Seite und im Prüfbericht.
- **Bereich:** 31 bis 730 Tage (die Alarmregeln brauchen 14 Tage Verlauf).
- **Ändern:** auf der Seite „Regeln“, Block „Löschfrist“. Ein Admin schlägt vor, ein Prüfer stimmt zu, in beide Richtungen. Bis dahin gilt der alte Wert. Ohne Prüfer wird die Änderung markiert und geloggt (wie bei Freigaben, siehe 3).
- **Prüfkette bleibt prüfbar:** Vor dem Löschen schreibt der Job einen Vermerk ins Log (Monat, Anzahl Einträge, letzter Prüfwert). Die Prüfung beginnt beim ersten verbliebenen Eintrag und vergleicht dessen Vorgänger-Prüfwert mit dem Vermerk: „Prüfkette in Ordnung ab ‹Datum›, davor gelöscht nach Löschfrist“. Ein Monat, der ohne Vermerk fehlt, fällt als Lücke auf.
- **Mit gelöscht** werden Alarme, erledigte Aufgaben und beendete Not-Aus-Einträge, die älter als die Frist sind, und Objekte, die so lange aus ihrer Quelle verschwunden sind. Offene Aufgaben und ein laufender Not-Aus bleiben. Der Postausgang bleibt bei 30 Tagen.
- **Takt:** einmal täglich nachts im Worker. Er legt die Monatsabschnitte im Voraus an und löscht fällige Monate.
- **Absicherung:** Ein Trigger verbietet Ändern und Löschen einzelner Einträge. Ganze Monate entfernt nur eine Datenbank-Funktion, die die Frist prüft und den Vermerk schreibt. Weil es bei Coolify nur einen Datenbank-Nutzer gibt, deckt jede andere Lücke die Prüfkette auf.
- Ein Aussetzen der Löschung („Legal Hold“) gibt es in M6 nicht.

**Mitbestimmung:** Weil es einen Betriebsrat gibt, braucht es eine **Betriebsvereinbarung** (§ 87 Abs. 1 Nr. 6 BetrVG). Die App unterstützt das so:
- Protokoll und Auswertungen zeigen die Mitarbeiter **mit Namen**. Eine Pseudonymisierung der Mitarbeiter („MA-0042“) gibt es nicht (geändert am 13.12.2026).
- Der **Regelkatalog** kann Anlage der Betriebsvereinbarung werden, insbesondere die automatische Deaktivierung.

**Prüfer-Ansicht** (bestätigt am 13.12.2026):
- **Seite „Prüfbericht“** für Prüfer und Admins, nur lesend und druckbar (Browser → PDF), z.B. als Anlage zur Betriebsvereinbarung oder zum Verarbeitungsverzeichnis. Blöcke:
  1. Stand: Datum, Version, Prüfkette des Logs in Ordnung, Löschfrist.
  2. Quellen: Einstellung (Nur lesen, Entwürfe, ⚡), Ampel, Not-Aus.
  3. Einstufung: Anzahl der Objekte pro Stufe und Quelle, noch nicht eingestufte.
  4. Rechte: Tabelle Person × Quelle mit 👁 ✏️ ⚡ als Anteil („4 von 80“).
  5. MCPs: Person, Name, Vorlage, Status, freigegeben von wem.
  6. Regeln: Sperr- und Alarmregeln mit Werten und allen Abweichungen pro MCP.
  7. Besondere Vorgänge im Zeitraum der Löschfrist: Freigaben und Rechte ohne zweite Person (die markierten), Not-Aus, automatische Sperren, Freischaltungen von ⚡.
- **Benachrichtigung der Prüfer:** nur per E-Mail, wenn sie handeln müssen oder eine Kontrolle umgangen wurde: „Wartet auf Ihre Freigabe“ (wenn es keinen zweiten Admin gibt) und „Freigabe ohne zweite Person“ (wenn etwas markiert freigegeben wurde). Alarm-Mails bekommen sie nicht.
- **Persönliche Ordner:** Prüfer bekommen keine Namen von Ordnern in persönlichen Postfächern, auch nicht über die Schnittstelle. Sie sehen nur „Postfach von ‹Person›: 12 Ordner, 2 Ausnahmen (1× 🔴)“. Admins brauchen die Namen für die Ausnahmen.

**Export** (bestätigt am 13.12.2026):
- **Protokoll** (Admins und Prüfer): Knopf „Exportieren“ auf der Protokoll-Seite, mit den aktuellen Filtern und einem Zeitraum. Zwei Formate:
  - **CSV** zum Lesen in Excel (Semikolon, UTF-8 mit BOM): Zeit, Art, Person, MCP, Vorgang (lesbarer Text), Objekt, Ergebnis bzw. Grund, Details.
  - **JSON mit Prüfwerten**, damit sich die Prüfkette auch außerhalb der App nachrechnen lässt.
- **Eigenes Protokoll** (alle Rollen, unter „Mein Protokoll“): dieselben Formate, nur die eigenen Einträge. Das ist die Auskunft (Art. 15 DSGVO) und Datenübertragbarkeit (Art. 20) auf Knopfdruck.
- **Prüfbericht:** Export ist der Ausdruck als PDF über den Browser. Einen eigenen Export der Konfiguration gibt es nicht.
- **Jeder Export steht im Log:** Person, Art, Format, Zeitraum, Filter, Anzahl Einträge.
- **Kein automatisches Archiv vor dem Löschen,** das würde die Löschfrist aushebeln. Beim Export steht der Hinweis, dass für heruntergeladene Dateien die Löschfrist nicht gilt und das Unternehmen verantwortlich ist.
- **Umfang:** keine feste Obergrenze, die Datei wird gestreamt. Mehr als die Löschfrist gibt es ohnehin nicht.

**„Meine MCPs“ und eigenes Log** (bestätigt am 13.12.2026):
- **Seite „Mein Protokoll“** für alle Rollen: bei Mitarbeitern als Eintrag in der Navigation, bei Admins und Prüfern unter „Mein Konto“. Jede eigene MCP-Zeile hat einen Link „Protokoll“, gefiltert auf diesen MCP.
- **„Meine MCPs“** bleibt der Reiter „MCPs“ im eigenen Haus (Verbindungsadresse, Verbindungen trennen, „Rechte ansehen“), dazu der Link ins eigene Protokoll. Eine eigene Seite gibt es nicht.
- **Inhalt:** alles, was die Person betrifft:
  - eigene Anmeldungen, auch fehlgeschlagene, und Sperren nach Fehlversuchen,
  - Verbindungen und Trennungen ihrer MCPs mit Namen des Clients,
  - jeder MCP-Aufruf: Werkzeug, Objekt, Kennung, Anzahl Ergebnisse, erlaubt oder blockiert mit Grund, gekürzt,
  - Admin-Änderungen, die sie betreffen: Rechte, Rolle, MCP angelegt, freigegeben, gesperrt, wieder eingeschaltet, Vorlage, Kontozuordnung, Konto zurückgesetzt,
  - Alarme und automatische Sperren zu ihren MCPs, Not-Aus für sie persönlich und global.
- **Wer gehandelt hat:** Bei Admin-Änderungen steht der Name des Admins, es ist eine dienstliche Handlung.
- **Nicht sichtbar:** Einträge zu anderen Personen, interne Systemeinträge, Prüfwerte.
- Lesbare Texte wie im Protokoll, Filter nach Zeitraum, MCP und Art (Anmeldung, MCP-Aufrufe, Änderungen). Es gilt dieselbe Löschfrist.

**Anonymisierung personenbezogener Daten in den Quellen** (Richtung bestätigt am 13.12.2026, Umsetzung zurückgestellt):
- **Zweck:** In den Quellen stehen Daten Dritter (Kunden, Absender, Kontakte). Diese Personen haben einer Verarbeitung durch ein externes Sprachmodell eventuell nicht zugestimmt. Ihre personenbezogenen Daten sollen deshalb anonymisiert werden können, bevor ein Ergebnis an die KI geht. Es geht nicht um die Auswertung von Mitarbeitern.
- **Wo:** ein Schritt in der Pipeline nach dem Filtern der Rechte, vor dem Kürzen und dem Log (siehe 13).
- **Schalter pro Datenquelle,** den der Admin bedient. Ist er an, bekommt jeder MCP die Inhalte dieser Quelle nur anonymisiert.
- **Einschalten** darf jeder Admin sofort, weil es strenger ist. **Ausschalten** braucht eine Begründung und die Zustimmung eines Prüfers (z.B. des DSB). Bis dahin bleibt die Anonymisierung an, ohne Prüfer geht Ausschalten nicht. Beides steht im Log.
- **Zurückgestellt:** Admins sollen mehr Mitsprache bekommen, was anonymisiert wird und was nicht. Dafür wird die Oberfläche separat entworfen. Erst danach werden die Einzelfragen geklärt: was erkannt und ersetzt wird, Form der Platzhalter, Technik (z.B. Presidio als eigener Container oder eingebaute Erkennung), Umgang mit Platzhaltern beim Schreiben (Entwürfe, Issues, KI-Ablage).

## 11. Sicherheit der App selbst

Die App ist das wertvollste System, weil sie alle Zugänge hält. Deshalb:
- **Tresor verschlüsselt:** Der Schlüssel liegt nicht in derselben Datenbank.
- **Zweiter Faktor:** für Admins Pflicht, für alle anderen freiwillig (siehe 4).
- **Schutz vor Passwort-Raten:** Sperre nach Fehlversuchen. Jeder Code aus der Authenticator-App gilt nur einmal.
- **HTTPS:** Weil Passwörter über das Netz gehen, laufen Kundeninstanzen nur mit HTTPS. Die App erzwingt das (bestätigt am 21.12.2026): Anfragen ohne HTTPS lehnt sie ab, auch in der Betreiber-Sicht. Ausgenommen ist nur localhost.
- **Not-Aus:** global, pro Quelle, pro Mitarbeiter (bestätigt am 13.12.2026):
  - **Wirkung:**
    - Global: Alle MCPs sind gestoppt.
    - Pro Quelle: Ihre Werkzeuge werden nicht angeboten, Aufrufe abgelehnt. Synchronisierung und Gesundheitsprüfung pausieren, die App hat keinen Kontakt zur Quelle.
    - Pro Mitarbeiter: Alle MCPs der Person sind gestoppt. Das Konto bleibt aktiv, anders als beim Deaktivieren.
    - Pro MCP gibt es schon „Sperren“.
  - **Sofort:** Geprüft wird bei jeder Anfrage direkt in der Datenbank, ohne Zwischenspeicher, vor den Rechten und ohne die Quelle zu fragen. Laufende Aufrufe dürfen enden. Die KI erfährt „Zugriff durch Not-Aus gestoppt“, ohne Namen. Im Log steht „blockiert: Not-Aus“.
  - **Pausieren oder trennen:** Standard ist pausieren, die Verbindungen bleiben bestehen. Mit dem Häkchen „zusätzlich alle Verbindungen trennen“ werden alle Tokens im Geltungsbereich widerrufen, und die KI-Clients müssen sich neu verbinden.
  - **Wer:**
    - Auslösen darf jeder Admin, ohne zweite Person, Begründung freiwillig.
    - Aufheben darf jeder Admin, mit Pflicht-Begründung. Eine zweite Person braucht es nicht, damit sich ein einzelner Admin nicht aussperrt.
    - Prüfer sehen Zustand und Geschichte, lösen aber nichts aus.
    - Auslösen und Aufheben stehen im Log, die Geschichte bleibt erhalten (wer, wann, Grund, wer aufgehoben hat).
  - **Oberfläche:**
    - Global: Eintrag „Not-Aus“ in schwachem Rot ganz unten im Konto-Menü, unter der Versionsnummer, nur für Admins, mit Bestätigung (geändert am 14.12.2026, vorher ein roter Knopf in der Navigation). Solange er aktiv ist, zeigt ein rotes Band in der ganzen App „Not-Aus aktiv seit … (‹Admin›)“ mit „Aufheben“. Alle Datenleitungen in der Stadt sind grau.
    - Quelle: „Quelle stoppen“ im Quellen-Popup. Der Gebäude-Chip zeigt „gestoppt“, die Leitungen dorthin sind grau.
    - Person: „Alle MCPs stoppen“ im Personen-Popup. Der Haus-Chip zeigt „gestoppt“.
    - In der Ansicht „effektive Rechte“ erscheint der Not-Aus als sperrende Ebene.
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
- **„Update verfügbar“** (bestätigt am 13.12.2026):
  - Der Release-Workflow legt nach dem erfolgreichen Bau des Images ein GitHub-Release mit kurzen Release-Notes an.
  - Der Worker fragt einmal am Tag die öffentliche Schnittstelle `releases/latest` des Repos ab, ohne Zugangsdaten, und speichert das Ergebnis. Es zählen nur Versionen X.Y.Z, die höher sind als die laufende.
  - Die App schickt dabei nichts mit, GitHub sieht nur die IP-Adresse des Servers. Mit `UPDATE_CHECK=false` ist die Abfrage aus, dann gibt es keinen Hinweis.
  - Nur Admins sehen den Hinweis: ein Punkt am Konto-Menü, dort „Update verfügbar: X.Y.Z“ mit Link zu den Release-Notes und dem Satz „Versionsnummer in Coolify erhöhen und neu ausrollen, ein Backup entsteht automatisch.“ Kein Banner, keine Aufgabe, keine Mail.
  - Bei betreuten Instanzen (`DATA_TOWN_MANAGED=true`) lautet der Satz „Der Betreiber spielt Updates ein“.
  - `/api/status` liefert die neue Version nur angemeldeten Admins mit, `/health` bleibt unverändert.
- **Kein automatisches „latest“:** Instanzen laufen nur auf freigegebenen Versionsnummern. Die Version ist in der App sichtbar.
- **Beim Start** legt die App ein Backup an und spielt Datenbankänderungen automatisch ein. Das muss auch klappen, wenn ein Kunde Versionen überspringt. **Rollback** heißt: vorherige Version starten und das Backup einspielen.
- **Backup vor Migrationen** (bestätigt am 13.12.2026):
  - Die App sichert mit `pg_dump` (Custom-Format). Der Postgres-Client gehört dafür ins Image.
  - Gesichert wird nur, wenn Migrationen ausstehen, also beim ersten Start einer neuen Version. Das geschieht innerhalb der Migrationssperre, damit nur einer von web und worker sichert.
  - Die Backups liegen in einem eigenen Volume (`/backups`). Der Dateiname nennt Zeitpunkt, App-Version und Schema-Version.
  - **Ohne Backup keine Migration:** Scheitert das Backup, bricht der Start mit klarer Meldung ab, und die Datenbank bleibt unverändert.
  - Die App behält die letzten 5 Backups vor Migrationen und löscht ältere. Sie ersetzen nicht die täglichen Backups von Coolify, sondern sichern genau den Stand vor einem Update.
  - Bei leerer Datenbank (neue Instanz) gibt es kein Backup.
  - Das Backup enthält den Tresor nur verschlüsselt. Ohne den Hauptschlüssel ist es wertlos, er wird deshalb gesondert gesichert.
- **Rollback und Wiederherstellung** (bestätigt am 13.12.2026):
  - In Coolify ohne Terminal: `DATA_TOWN_VERSION` auf die vorherige Version setzen, `DATA_TOWN_RESTORE` auf den Namen der Backup-Datei, neu ausrollen.
  - Beim Start, vor den Migrationen und innerhalb derselben Sperre, prüft die App die Datei: Sie muss existieren, und ihre Schema-Version darf nicht neuer sein als die App. Sonst bricht der Start mit klarer Meldung ab.
  - Vor dem Einspielen sichert die App den aktuellen Stand als „vor-wiederherstellung“. So geht nichts verloren, was zwischen Update und Rollback entstanden ist, z.B. Log-Einträge.
  - Danach leert sie die Datenbank und spielt das Backup mit `pg_restore` ein. Die Wiederherstellung wird in der Datenbank vermerkt und steht im Log (System, Datei).
  - Anschließend läuft der Start normal weiter. Ist das Backup älter als die App, werden die fehlenden Migrationen wieder eingespielt. Derselbe Weg dient so auch der Wiederherstellung ohne Versionswechsel.
  - Bleibt die Variable stehen, passiert beim nächsten Start nichts mehr, nur eine Warnung im Log.
  - Ist die Datenbank neuer als die App und keine Variable gesetzt, nennt die Fehlermeldung die vorhandenen Backups und den Ablauf.
  - Das kann erst die Version mit M7. Für einen Rollback auf ältere Versionen ist das Backup-Volume zusätzlich nur lesend im Postgres-Container eingehängt. Die Anleitung nennt den Befehl für das Coolify-Terminal als Notweg.
- **Betreiber-Sicht:** Ein zentraler Überblick über alle Instanzen zeigt nur Gesundheit und Version, **nie Kundendaten oder Logs**. Selbst betriebene Instanzen erscheinen dort nur, wenn der Kunde zustimmt.
- **Betreiber-Sicht im Detail** (bestätigt am 13.12.2026):
  - Eine dritte Rolle `operator` im selben Image, als eigene kleine Bereitstellung auf dem Coolify des Betreibers (Vorlage `deploy/operator/docker-compose.yml`).
  - Sie fragt jede Minute das öffentliche `/health` der Instanzen ab. An den Instanzen ändert sich nichts, keine Instanz schickt etwas nach außen. Zustimmung bei selbst betriebenen Instanzen heißt: Der Kunde nennt die Adresse, der Betreiber trägt sie ein.
  - Ohne eigene Datenbank: Die Liste steht in `OPERATOR_INSTANCES` (Name=Adresse, durch Kommas getrennt), der letzte Zustand liegt im Speicher.
  - Eine Tabelle im Aussehen der App: Name, Ampel (ok, eingeschränkt, nicht erreichbar), Version, Schema-Version, „Update verfügbar“ (eigene tägliche Abfrage bei GitHub) und „zuletzt erreichbar“.
  - Geschützt mit Passwort (`OPERATOR_PASSWORD`, mindestens 16 Zeichen, HTTP Basic Auth) und HTTPS über Coolify, weil schon die Kundenliste vertraulich ist.
  - Kein eigener Versand in M7. Ausfälle melden die Benachrichtigungen von Coolify („unhealthy“), die Anleitung zeigt das Einschalten.
- **Einrichtungsanleitung** (bestätigt am 13.12.2026):
  - Eine Datei `deploy/EINRICHTUNG.md` auf Deutsch, verlinkt aus der README, für die IT des Kunden.
  - Nur für Coolify, weil die Vorlage dessen automatische Variablen nutzt. Ohne Coolify (eigene Variablen, eigener HTTPS-Proxy) kommt später.
  - Aufbau: Vorbereitungsliste (Server, Domain, SMTP, seven.io, mindestens zwei Admins und ein Prüfer, pro Quelle wer was tun muss, z.B. ein Nextcloud-Konto ohne Admin-Rechte mit App-Passwort), Instanz in Coolify anlegen, Hauptschlüssel sichern, Backups, Ersteinrichtung, erste Quellen, KI-Client verbinden, Betrieb (Update, Rollback, Notweg, Benachrichtigungen bei Ausfall), häufige Fehler.
  - Am Ende ein kurzer Abschnitt für den Betreiber zu betreuten Instanzen: `DATA_TOWN_MANAGED=true`, Eintrag in der Betreiber-Sicht, AVV, feste ausgehende IP.
  - Geprüft wird sie lokal mit der Deploy-Vorlage auf leeren Volumes (inklusive Update, Backup und echtem Rollback) und danach auf einer neuen Coolify-Ressource.
- **Pro Instanz:** eigener Tresor-Schlüssel und eigene Backups. Eine Instanz kann wiederhergestellt werden, ohne andere Kunden zu berühren.
- **OAuth-Apps** (Google, Microsoft, Notion, Miro …) registriert jeder Kunde in seinem eigenen Konto, wo möglich als interne App.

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
- Nur der Löschfrist-Job entfernt ganze Monate, über eine eigene Datenbank-Funktion mit Vermerk (siehe 10, „Löschfrist im Detail“).

**OAuth für MCP:**
- Die App ist selbst der OAuth-Server für die KI-Clients.
- Clients weisen sich bevorzugt mit einem **Client ID Metadata Document (CIMD)** aus (bestätigt am 14.12.2026):
  - Die `client_id` ist eine HTTPS-Adresse, unter der der Client seine Angaben veröffentlicht, z.B. `https://chatgpt.com/oauth/client.json`. Claude und ChatGPT nutzen das von selbst, sobald der OAuth-Server es anbietet.
  - Angenommen wird jede HTTPS-Adresse, so offen wie die Selbst-Registrierung (siehe 1: Welches KI-Tool genutzt wird, regelt das Unternehmen organisatorisch). Die Zustimmungsseite zeigt die Domain des Clients deutlich an, die Freigabe bleibt bei der Person.
  - Der Abruf ist gegen SSRF geschützt: nur HTTPS, nur öffentliche Adressen, keine Weiterleitungen, Zeit- und Größenlimit, Zwischenspeicher.
  - Ein Client per CIMD ist ein Eintrag, egal wie oft er sich verbindet.
- Die **Selbst-Registrierung** (Dynamic Client Registration) bleibt für ältere Clients, solange die MCP-Spezifikation sie führt. Sie ist seit 2026-07-28 veraltet und frühestens ab 2027-07-28 entfernbar.
- Die Antwort der Anmeldung nennt den Aussteller (`iss`, RFC 9207), auch bei Fehlern.
- Angemeldet wird mit dem eigenen Konto der Person, mit zweitem Faktor, wo er eingerichtet ist.
- Jedes Token kann sie sofort widerrufen.

**MCP-Protokoll** (bestätigt am 14.12.2026):
- Der MCP-Endpunkt spricht die Spezifikation 2026-07-28 und für ältere Clients weiter 2025-11-25. Beides läuft am selben Endpunkt, zustandslos und ohne Sitzungen. Nur 2026 anzubieten ginge nicht, denn ältere Clients können dann nicht mehr verbinden.
- Grundlage ist das offizielle SDK v2 (`@modelcontextprotocol/server`). Die Umstellung kommt vor dem 27.01.2027, denn bis dahin hat das SDK v1 Updates zugesagt.
- Rechte, Log und Not-Aus richten sich nur nach dem Token und dem Inhalt der Anfrage. Die neuen Kopfzeilen (`Mcp-Method`, `Mcp-Name`) prüft das SDK gegen den Inhalt.

**Adressen:** Jeder MCP hat eine eigene Adresse (`/mcp/<id>`). Ein Token gilt nur für genau diesen MCP.

**Connectors:**
- fest eingebaute Module im Repo (`connectors/<name>`), keine nachladbaren Plugins,
- neue Connectors kommen per Update.

**Ablauf einer MCP-Anfrage:**
1. Netz und Token prüfen.
2. Not-Aus prüfen.
3. Arbeitszeit prüfen.
4. Effektive Rechte laden (global ∩ Mitarbeiter ∩ MCP). Sie werden zwischengespeichert und bei jeder Änderung verworfen.
5. Schreiblimit prüfen, Menge (`limit`) begrenzen.
6. Connector mit dem Zugang aus dem Tresor ausführen.
7. 🔴-Objekte und nicht freigegebene Objekte aus dem Ergebnis entfernen, auf die erlaubte Menge kürzen.
8. Log-Eintrag schreiben (nur Kennungen, siehe 10).
9. Antwort an den KI-Client.

Die Alarmregeln wertet der Worker danach asynchron aus.

**Daten und Anonymisierung:**
- **Immer live.** Inhalte werden nie kopiert (siehe 1). Gesucht wird in der Quelle selbst. Der früher geplante freiwillige Index (Volltext und Vektoren) ist gestrichen (21.12.2026).
- **Anonymisierung live (Ausbau nach v1):** Ein zusätzlicher Schritt in der Pipeline ersetzt Namen, E-Mail-Adressen usw., bevor das Ergebnis an die KI geht. Er kommt nach dem Filtern. Geschaltet wird pro Quelle (siehe 10, „Anonymisierung“), feinere Optionen wie „🟡 nur anonymisiert lesen“ klärt der separate Entwurf der Oberfläche. Werkzeug z.B. Microsoft Presidio (Open Source, kann Deutsch).

**Netzwerk bei betreuten Instanzen:**
- Dein Server hat eine feste ausgehende IP, die Kunden in ihrer Firewall freischalten.
- Wer seine Quellen nicht nach außen öffnen will, nimmt die selbst betriebene Variante.
- Kein VPN pro Kunde.

**Deploy-Paket** (`deploy/docker-compose.yml`):
- `web` und `worker`: dasselbe Image,
- `postgres` als Image mit pgvector. Die Erweiterung wird nicht genutzt, das Image bleibt, damit laufende Instanzen nichts umstellen müssen.

TLS, Domain und tägliche Datenbank-Backups übernimmt Coolify.

## 14. Oberfläche: Datenstadt

Grundlage ist das UI-Konzept „Datenstadt“ (Konzept 6). Datenquellen erscheinen als Bürogebäude in einer isometrischen Mini-Stadt, Personen als Wohnhäuser. Wählt man eine Person, zeigen Datenleitungen zu den Gebäuden, auf die sie zugreifen darf: durchgezogen mit ✏️, gestrichelt bei nur 👁. Details stehen in Popups über der Karte. Bestätigte Festlegungen:

- **Rechte, Einstufung und Objekte:** wie in den Abschnitten 7 und 8 festgelegt (eine Stufe pro Objekt, Schalter 👁/✏️/⚡ pro Person und Objekt, Aktionen über die Vorlage des MCP).
- **Schalter 👁 ✏️ ⚡** (bestätigt am 13.12.2026):
  - Sie stehen im Quellen-Popup und im Personen-Popup nebeneinander, pro Person und Objekt.
  - Drei Zustände: **nicht möglich** (gestrichelt, ausgegraut, ein Tooltip nennt den Grund, z.B. „Quelle nur lesend“ oder „archiviert“), **aus** (grauer Rahmen ohne Füllung), **an** (in der Akzentfarbe gefüllt mit Haken). So sind aus und an klar zu unterscheiden.
  - Die Datenleitung ist durchgezogen, sobald die Person bei der Quelle mindestens ein ✏️ hat.
  - Eigene Rechte erweitert ein anderer Admin, wie bei 👁 (siehe 8).
- **MCPs** (bestätigt am 13.12.2026):
  - Sie stehen im Personen-Popup als zweiter Reiter „MCPs“ neben „Quellen“.
  - Pro MCP gibt es eine Zeile mit Name, Vorlage, Status und Verbindungsadresse zum Kopieren, dazu die verbundenen Clients mit „Trennen“ und den Knopf „Rechte ansehen“ (siehe 8, MCP-Ebene).
  - Die Freigabe durch eine zweite Person geschieht dort, angelegt wird ein MCP ebenfalls dort.
  - In der Stadt zeigt der Haus-Chip die Zahl der aktiven Verbindungen und einen Punkt, wenn ein MCP auf Freigabe wartet.
  - Die Datenleitungen zeigen die Rechte der Person, nicht einzelne MCPs.
- **Zustand der Quellen** (bestätigt am 13.12.2026):
  - Der Marker über dem Gebäude zeigt die Ampel. Bei Grün ist es ein kleiner grüner Punkt im weißen Kreis, Gelb und Rot füllen den Kreis.
  - Bei Rot ist zusätzlich die Kante des Gebäudes rot gestrichelt. Die Akzentfarbe (Orange) bleibt der Auswahl vorbehalten.
  - Der Gebäude-Chip zeigt „3 neu“, solange Objekte nicht eingestuft sind.
  - Das Quellen-Popup hat einen Block „Zustand“ mit den einzelnen Prüfungen, der letzten Synchronisierung und „Jetzt synchronisieren“.
- **Neue Quellen** (bestätigt am 13.12.2026):
  - Auf dem nächsten freien Bauplatz steht ein gestricheltes Gebäude „+ Quelle anbinden“.
  - Es öffnet ein Fenster mit allen Quellen, die Data Town anbinden kann, als alphabetisches Raster mit Icon und Suchfeld (bestätigt am 18.12.2026). Die Icons bringt die App selbst mit, geladen wird nichts von außen.
  - Nach der Wahl folgt der Assistent der Quelle: Name und bei GitHub optional die Organisation angeben, App bei GitHub anlegen (oder App-ID und Schlüssel eintragen), App installieren, danach wird automatisch synchronisiert.
  - Bauplätze kommen aus einer festen Liste und werden der Reihe nach vergeben, gespeichert wird dafür nichts. Ist die Liste voll, wächst die Stadt um einen Block.
- **Navigation und Rollen** (bestätigt am 13.12.2026):

  | Eintrag | Admin | Prüfer | Mitarbeiter |
  |---|---|---|---|
  | Stadtplan | alles bedienbar | alles sichtbar, Schalter gesperrt | nur das eigene Haus und die eigenen Rechte |
  | Einstufung (Liste aller Objekte, ⬜ zuerst, mehrere auf einmal) | bedienbar | lesen | – |
  | Nutzer | bedienbar | – | – |
  | Regeln (Sperrregeln, Alarmregeln, Benachrichtigungen) | bedienbar | lesen | – |
  | Aufgaben (mit Zahl der offenen) | bedienbar | lesen | – |
  | Protokoll (mit Filter „MCP“) | ✓ | ✓ | – |
  | Mein Protokoll (ab M6) | unter „Mein Konto“ | unter „Mein Konto“ | ✓ |
  | Bewohner (Personenliste) | ✓ | ✓ | – |
  | Prüfbericht (nur lesen, druckbar, ab M6) | ✓ | ✓ | – |
  | Konto (Fuß: Mein Konto, Abmelden, bei Admins ganz unten „Not-Aus“, siehe 11) | ✓ | ✓ | ✓ |

  - Eine eigene Seite „Quellen“ gibt es nicht, das erledigen das Gebäude-Popup und der Umschalter „Liste“.
  - Prüfer dürfen im MCP-Reiter einen wartenden MCP freigeben, wenn es keinen weiteren Admin gibt. Mitarbeiter sehen dort ihre Verbindungsadressen und trennen eigene Verbindungen.
  - Login, Einrichtung, Einladung, Zustimmung beim Verbinden (`/oauth/freigabe`) und deren Fehlerseite liegen außerhalb der Stadt, als zentrierte Karte im selben Aussehen.
- **Name und Aussehen** (bestätigt am 13.12.2026, Logo und Akzentfarbe geändert am 14.12.2026):
  - In der Oberfläche heißt die App „Data Town“, das Logo ist das von ai up (https://ai-up.club), auch als Favicon. Technisch bleibt es bei „data-town“ (Repo, Image, Domain).
  - Die ganze App nutzt das Aussehen „Linear hell“: Schrift Inter (Grundgröße 13px), Akzentfarbe Orange `#E94100` (die Primärfarbe von ai up), Grautöne, Radien und Schatten aus dem UI-Konzept. Umgesetzt als Theme der bestehenden Komponenten-Bibliothek.
  - Vorerst nur hell. Ein dunkles Thema ist eine eigene Design-Aufgabe.

## 15. Umfang

**v1:**
- Quellen: Mailserver (IMAP), Nextcloud, GitHub
- Aktionen: 👁 und ✏️; ⚡ standardmäßig gesperrt und pro Quelle freischaltbar, zuerst bei GitHub
- Regeln: fester Katalog
- Benachrichtigung per E-Mail und SMS
- Rollen: Admin, Prüfer, Mitarbeiter

**Später:**
- weitere ⚡-Aktionen (z.B. Senden über SMTP)
- weitere Quellen: Notion, Miro, MS Teams (M10, siehe 5), WordPress; Gmail über die Mail-Quelle
- eigene Regeln
- Anbindung externer Ticketsysteme
- Anonymisierung live, pro Quelle schaltbar (Richtung bestätigt, siehe 10)

## 16. Offene Punkte

- **Anonymisierung personenbezogener Daten in den Quellen:** Richtung bestätigt (siehe 10), Umsetzung zurückgestellt, bis die Oberfläche für die Mitsprache der Admins entworfen ist.

Die Einzelfragen zu M7 sind am 13.12.2026 bestätigt: Backup vor Migrationen, Rollback und Wiederherstellung, „Update verfügbar“, Betreiber-Sicht und Einrichtungsanleitung (alle in 12). Die Einzelfragen zu M6 sind am 13.12.2026 bestätigt: Prüfer-Ansicht, eigenes Log, Löschfrist und Export (alle in 10). Die Einzelfragen zu M5 sind am 13.12.2026 bestätigt: Auswertung, Alarmregeln im Detail, Einstellen, Deaktivieren und Wiedereinschalten, Empfänger und Inhalt, E-Mail-Versand, SMS und Aufgabenliste (alle in 9). Die Einzelfragen zu M4 sind am 13.12.2026 bestätigt: Zugangsarten und Kontozuordnung (siehe 5), Mail- und Nextcloud-Objekte, Aktionen und Schreibziele (siehe 8, „Mail und Nextcloud“), Vererbung und Vorschläge (siehe 7), Gesundheitsampel (siehe 6). Die Einzelfragen zu M3 sind am 13.12.2026 bestätigt: ✏️ und ⚡ bei GitHub und die MCP-Ebene (siehe 8), die Sperrregeln (siehe 9), der Not-Aus (siehe 11). Die Reihenfolge der Umsetzung steht in [UMSETZUNG.md](UMSETZUNG.md).