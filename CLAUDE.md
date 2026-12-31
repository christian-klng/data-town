# Data Town

Aufbau, lokale Entwicklung und Konfiguration: [ENTWICKLUNG.md](ENTWICKLUNG.md).

## Release

Bei jedem Release die Version an **zwei Stellen** auf denselben Wert setzen:

1. `package.json`, mit `npm version X.Y.Z --no-git-tag-version` (ändert auch `package-lock.json`)
2. `deploy/docker/.env.example` (`DATA_TOWN_VERSION`): Diese Version installieren neue Nutzer.

Dazu in `CHANGELOG.md` den Abschnitt „Noch nicht veröffentlicht“ in die neue Version umbenennen bzw. einen Abschnitt anlegen. Vor dem Commit prüfen:

```bash
node deploy/check.mjs
```

Danach Tag setzen und pushen, siehe [ENTWICKLUNG.md](ENTWICKLUNG.md#release).

## Vorlagen

Es gibt zwei Vorlagen: `deploy/docker-compose.yml` (Coolify) und `deploy/docker/docker-compose.yml` (Docker Compose). Neue Variablen, Dienste oder Images immer in beiden ändern.

`deploy/check.mjs` läuft auch in der CI. Es schlägt fehl, wenn die Vorlagen bei Image, Befehl oder Variablen auseinanderlaufen oder die beiden Versionen verschieden sind. Dann wird auch kein Release veröffentlicht. Mit dem Hinweis „Update verfügbar“ in der App hat das nichts zu tun: Der vergleicht die laufende Version mit dem neuesten GitHub-Release.
