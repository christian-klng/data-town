import { getAlarmRules } from "../alarms/rules.js";
import { verifyAuditChain } from "../audit/audit.js";
import { getRetention } from "../audit/retention.js";
import { LOCK_MINUTES, MAX_FAILED_LOGINS } from "../auth/accounts.js";
import { PASSWORD_MIN_LENGTH } from "../auth/passwords.js";
import { listUsers } from "../auth/users.js";
import type { Config } from "../config.js";
import { connectorFor } from "../connectors/registry.js";
import type { SourceKind } from "../connectors/types.js";
import type { Sql } from "../db/client.js";
import { checkHealth } from "../health.js";
import { accessLookup, listSourceAccess } from "../mcp/grants.js";
import { listMcps } from "../mcp/mcps.js";
import { templateHasExecute } from "../mcp/permissions.js";
import { getNotificationView } from "../notify/settings.js";
import { listBackups } from "../ops/backup.js";
import { isNewer } from "../ops/updates.js";
import type { CheckStatus, SecurityCheck, SecurityFact, SecurityOverview } from "../shared/security.js";
import { listSources, type Source } from "../sources/sources.js";
import { lastReview, REVIEW_VALID_MONTHS } from "./access-review.js";
import { listAnswers } from "./answers.js";

/**
 * Sicherheits-Übersicht (KONZEPT.md, Abschnitt 17): was die App selbst messen kann, aus vorhandenen Daten und ohne
 * Anfragen nach außen. Selbst bestätigte Punkte kommen aus dem Quiz (answers.ts) und bleiben davon getrennt.
 */

type OverviewConfig = Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS"> &
  Partial<Pick<Config, "UPDATE_CHECK" | "DATA_TOWN_MANAGED" | "BACKUP_DIR">>;

const RANK: Record<CheckStatus, number> = { info: 0, ok: 1, attention: 2, problem: 3 };
const EVENT_DAYS = 30;
const STALE_DAYS = 90;
const DAY_MS = 86_400_000;

/** Quellen, deren Schnittstelle fest unter https:// liegt und die deshalb keine eigene Prüfung dazu haben. */
const ALWAYS_HTTPS: readonly SourceKind[] = ["github", "notion", "miro", "teams"];
const TRANSPORT_CHECKS = ["certificate", "encryption"];
/** So beginnt die Meldung der Connectors, wenn das Konto der Quelle zu viel darf (fehlende Rechte melden sie anders). */
const EXCESS_RIGHTS = "Mehr Rechte als vorgesehen";

const ok = (text: string): SecurityFact => ({ status: "ok", text });
const info = (text: string): SecurityFact => ({ status: "info", text });
const attention = (text: string): SecurityFact => ({ status: "attention", text });
const problem = (text: string): SecurityFact => ({ status: "problem", text });

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function names(values: string[]): string {
  const unique = [...new Set(values)];
  return unique.length > 5 ? `${unique.slice(0, 5).join(", ")} und ${unique.length - 5} weitere` : unique.join(", ");
}

function day(date: Date | string): string {
  return new Date(date).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" });
}

function check(input: Omit<SecurityCheck, "status" | "questions" | "link"> & Partial<Pick<SecurityCheck, "questions" | "link">>): SecurityCheck {
  const status = input.facts.reduce<CheckStatus>((worst, fact) => (RANK[fact.status] > RANK[worst] ? fact.status : worst), "info");
  return { questions: [], link: null, ...input, status };
}

export async function buildSecurityOverview(sql: Sql, config: OverviewConfig, now = new Date()): Promise<SecurityOverview> {
  const [allUsers, sources, mcps, access, chain, retention, alarmRules, notifications, health, answers] = await Promise.all([
    listUsers(sql),
    listSources(sql),
    listMcps(sql),
    listSourceAccess(sql),
    verifyAuditChain(sql),
    getRetention(sql),
    getAlarmRules(sql),
    getNotificationView(sql),
    checkHealth(sql, config),
    listAnswers(sql, now),
  ]);
  const eventsSince = new Date(now.getTime() - EVENT_DAYS * DAY_MS);
  const [events] = await sql<{ failed: number; reuse: number; network: number }[]>`
    select count(*) filter (where action = 'login.failed')::int as failed,
      count(*) filter (where action = 'mcp.token_reuse')::int as reuse,
      count(*) filter (where action = 'mcp.network_blocked')::int as network
    from audit_log where at > ${eventsSince} and action in ('login.failed', 'mcp.token_reuse', 'mcp.network_blocked')`;
  const [rights] = await sql<{ self_objects: number; self_sources: number; total: number; old: number }[]>`
    select (select count(*) from user_object_grants where self_granted)::int as self_objects,
      (select count(*) from user_source_access where self_granted)::int as self_sources,
      (select count(*) from user_object_grants)::int as total,
      (select count(*) from user_object_grants where granted_at < ${new Date(now.getTime() - STALE_DAYS * DAY_MS)})::int as old`;
  const [instance] = await sql<{ created_at: Date; master_key_changed_at: Date | null }[]>`
    select created_at, master_key_changed_at from instance`;
  const review = await lastReview(sql, now);
  const [restore] = await sql<{ file: string; restored_at: Date }[]>`
    select file, restored_at from restore_history order by id desc limit 1`;
  const [update] = await sql<{ checked_at: Date | null; latest_version: string | null; error: string | null }[]>`
    select checked_at, latest_version, error from update_check`;
  const clients = await sql<{ name: string }[]>`
    select distinct coalesce(c.name, 'Unbenanntes Werkzeug') as name
    from oauth_grants g join oauth_clients c on c.id = g.client_id where g.revoked_at is null order by 1`;

  // Konten mit offener Einladung können sich noch nicht anmelden und zählen nicht mit.
  const users = allUsers.filter((user) => user.active && user.hasPassword);
  const admins = users.filter((user) => user.role === "admin");
  const others = users.filter((user) => user.role !== "admin");
  const activeMcps = mcps.filter((mcp) => mcp.status === "active");

  return {
    generatedAt: now.toISOString(),
    managed: config.DATA_TOWN_MANAGED === true,
    answers,
    checks: [
      roles(),
      secondFactor(),
      passwords(),
      privileged(),
      approvals(),
      logging(),
      transport(),
      monitoring(),
      intrusion(),
      inventory(),
      storage(),
      masterKey(),
      network(),
      await backups(),
      updates(),
      vendors(),
      accessReview(),
    ],
  };

  function roles(): SecurityCheck {
    const reviewers = users.filter((user) => user.role === "pruefer").length;
    const facts = [
      admins.length >= 2 ? ok(`${admins.length} Admins`) : attention("Nur 1 Admin: Niemand kann als zweiter Admin freigeben oder vertreten"),
      reviewers > 0 ? ok(count(reviewers, "Prüfer", "Prüfer")) : attention("Kein Prüfer"),
    ];
    if (sources.length > 0) {
      const modeOf = accessLookup(access);
      const modes = users.flatMap((user) => sources.map((source) => modeOf(user.id, source.id)));
      const n = (mode: string) => modes.filter((value) => value === mode).length;
      facts.push(info(`Zugriff pro Person und Quelle: ${n("global")}× wie global, ${n("custom")}× angepasst, ${n("none")}× kein Zugriff`));
    }
    return check({
      id: "roles",
      label: "Rollen und Rechte",
      info: "Zwei Admins und ein Prüfer sind nötig, damit Freigaben durch eine zweite Person möglich sind.",
      facts,
      link: "/pruefbericht",
    });
  }

  function secondFactor(): SecurityCheck {
    const missing = admins.filter((user) => !user.totpEnabled).length;
    const facts = [
      missing === 0
        ? ok("Alle Admins nutzen ihn, er ist Pflicht")
        : attention(`${count(missing, "Admin hat", "Admins haben")} ihn noch nicht eingerichtet und ${missing === 1 ? "muss" : "müssen"} das bei der nächsten Anmeldung tun`),
    ];
    if (others.length > 0) {
      const enabled = others.filter((user) => user.totpEnabled).length;
      const text = `${enabled} von ${others.length} übrigen Personen nutzen ihn (freiwillig)`;
      facts.push(enabled === others.length ? ok(text) : attention(text));
    }
    return check({
      id: "second-factor",
      label: "Zweiter Faktor",
      info: "Anmeldung mit einem Code aus der Authenticator-App. Einrichten kann ihn jede Person unter „Mein Konto“.",
      facts,
      link: "/admin/nutzer",
    });
  }

  function passwords(): SecurityCheck {
    return check({
      id: "passwords",
      label: "Passwortregeln",
      info: "Fest eingebaut und für alle gleich.",
      facts: [
        ok(`Mindestens ${PASSWORD_MIN_LENGTH} Zeichen, gespeichert nur als Prüfwert (scrypt)`),
        ok(`${LOCK_MINUTES} Minuten Sperre nach ${MAX_FAILED_LOGINS} Fehlversuchen`),
      ],
    });
  }

  function privileged(): SecurityCheck {
    const executeSources = sources.filter((source) => source.accessLevel === "execute");
    const executeMcps = activeMcps.filter((mcp) =>
      templateHasExecute(mcp, executeSources.filter((source) => mcp.sourceIds === null || mcp.sourceIds.includes(source.id))),
    );
    const selfGranted = (rights?.self_objects ?? 0) + (rights?.self_sources ?? 0);
    const excess = sources.flatMap((source) =>
      source.healthChecks.filter((item) => item.message.startsWith(EXCESS_RIGHTS)).map((item) => problem(`${source.name}: ${item.message}`)),
    );
    return check({
      id: "privileged",
      label: "Privilegierte Zugriffe",
      info: "Wer besonders viel darf: Admins, Quellen und MCPs mit ⚡ Ausführen und Konten, mit denen Data Town auf Quellen zugreift.",
      facts: [
        info(count(admins.length, "Admin", "Admins")),
        info(executeSources.length ? `⚡ frei bei ${names(executeSources.map((source) => source.name))}` : "⚡ bei keiner Quelle frei"),
        info(`${count(executeMcps.length, "aktiver MCP", "aktive MCPs")} mit ⚡`),
        selfGranted ? attention(`${count(selfGranted, "Recht", "Rechte")} selbst vergeben, ohne zweiten Admin`) : ok("Keine selbst vergebenen Rechte"),
        ...excess,
      ],
      link: "/pruefbericht",
    });
  }

  function approvals(): SecurityCheck {
    const unreviewed = [
      ...mcps.filter((mcp) => mcp.status !== "disabled" && mcp.approvedWithoutSecondPerson).map((mcp) => `MCP „${mcp.name}“ (${mcp.userLabel})`),
      ...sources.filter((source) => source.accessWithoutSecondPerson).map((source) => `⚡ für ${source.name}`),
      ...(retention.withoutReviewer ? ["Löschfrist"] : []),
    ];
    const waiting =
      mcps.filter((mcp) => mcp.status === "pending" || mcp.pendingChange !== null).length +
      sources.filter((source) => source.pendingAccessLevel !== null).length +
      (retention.pending ? 1 : 0);
    return check({
      id: "approvals",
      label: "Freigabeprozess",
      info: "Eigene MCPs, ⚡ und eine neue Löschfrist gibt eine zweite Person frei. Gibt es keine, gilt die Änderung sofort und ist markiert.",
      facts: [
        unreviewed.length ? attention(`Ohne zweite Person freigegeben: ${names(unreviewed)}`) : ok("Nichts ohne zweite Person freigegeben"),
        info(waiting ? `${count(waiting, "Freigabe wartet", "Freigaben warten")}` : "Keine offenen Freigaben"),
      ],
      link: "/pruefbericht",
    });
  }

  function logging(): SecurityCheck {
    return check({
      id: "logging",
      label: "Protokollierung",
      info: "Anmeldungen, Änderungen durch Admins und jeder Aufruf der KI. Die Prüfkette zeigt, ob jemand Einträge geändert oder entfernt hat.",
      facts: [
        chain.ok ? ok(`Prüfkette in Ordnung, ${count(chain.checked, "Eintrag", "Einträge")} geprüft`) : problem(`Prüfkette unterbrochen ab Eintrag ${chain.brokenAtId}`),
        info(`Löschfrist ${retention.days} Tage`),
      ],
      link: "/protokoll",
    });
  }

  function transport(): SecurityCheck {
    const facts: SecurityFact[] = [ok("Data Town nimmt nur Verbindungen über HTTPS an")];
    const secure: string[] = [];
    const unknown: string[] = [];
    for (const source of sources) {
      const checks = source.healthChecks.filter((item) => TRANSPORT_CHECKS.includes(item.id));
      const bad = checks.filter((item) => item.status !== "green");
      for (const item of bad) facts.push({ status: item.status === "red" ? "problem" : "attention", text: `${source.name}: ${item.message}` });
      if (bad.length > 0) continue;
      (checks.length > 0 || ALWAYS_HTTPS.includes(source.kind) ? secure : unknown).push(source.name);
    }
    if (secure.length) facts.push(ok(`Verschlüsselt: ${names(secure)}`));
    if (unknown.length) facts.push(info(`Noch nicht geprüft: ${names(unknown)}`));
    if (notifications.email.configured && notifications.email.security === "none") facts.push(attention("E-Mail-Versand ohne Verschlüsselung"));
    return check({
      id: "transport",
      label: "Verschlüsselte Übertragung",
      info: "Verbindungen zu Data Town und von Data Town zu den Quellen. Welche TLS-Version der Proxy davor nutzt, sieht Data Town nicht.",
      facts,
      link: "/",
    });
  }

  function monitoring(): SecurityCheck {
    const withHealth = (status: Source["healthStatus"]) => sources.filter((source) => source.healthStatus === status).map((source) => source.name);
    const red = withHealth("red");
    const yellow = withHealth("yellow");
    const unknown = withHealth("unknown");
    const off = alarmRules.filter((rule) => !rule.enabled).map((rule) => rule.label);
    const facts = [
      health.worker.ok ? ok("Hintergrundprozess läuft") : problem("Hintergrundprozess läuft nicht: keine Alarme, keine Synchronisierung"),
      off.length ? attention(`Alarmregeln aus: ${names(off)}`) : ok(`Alle ${alarmRules.length} Alarmregeln sind an`),
      notifications.email.configured || notifications.sms.configured
        ? ok(`Alarme gehen per ${[notifications.email.configured ? "E-Mail" : "", notifications.sms.configured ? "SMS" : ""].filter(Boolean).join(" und ")} raus`)
        : attention("Weder E-Mail noch SMS eingerichtet, Alarme erreichen niemanden"),
    ];
    if (red.length) facts.push(problem(`Quellen auf Rot: ${names(red)}`));
    if (yellow.length) facts.push(attention(`Quellen auf Gelb: ${names(yellow)}`));
    if (unknown.length) facts.push(info(`Noch nicht geprüft: ${names(unknown)}`));
    if (sources.length > 0 && red.length + yellow.length + unknown.length === 0) facts.push(ok("Alle Quellen auf Grün"));
    return check({
      id: "monitoring",
      label: "Überwachung",
      info: "Ob Data Town selbst Störungen bemerkt und meldet. Fällt Data Town ganz aus, meldet das nur eine Überwachung von außen, z.B. Coolify.",
      facts,
      link: "/regeln",
    });
  }

  function intrusion(): SecurityCheck {
    const { failed, reuse, network: blocked } = events ?? { failed: 0, reuse: 0, network: 0 };
    const rule = alarmRules.find((entry) => entry.rule === "failed_logins");
    return check({
      id: "intrusion",
      label: "Angriffserkennung",
      info: `Auffälligkeiten in Data Town in den letzten ${EVENT_DAYS} Tagen. Das Firmennetz sieht Data Town nicht.`,
      facts: [
        rule?.enabled ? ok("Alarm bei mehreren fehlgeschlagenen Logins ist an") : attention("Alarm bei mehreren fehlgeschlagenen Logins ist aus"),
        reuse ? attention(`${count(reuse, "Token", "Tokens")} doppelt benutzt, Verbindung wurde gesperrt`) : ok("Keine doppelt benutzten Tokens"),
        info(count(failed, "fehlgeschlagener Login", "fehlgeschlagene Logins")),
        info(`${count(blocked, "Aufruf", "Aufrufe")} aus fremden Netzen abgelehnt`),
      ],
      link: "/protokoll",
    });
  }

  function inventory(): SecurityCheck {
    const total = sources.reduce((sum, source) => sum + Object.values(source.counts).reduce((a, b) => a + b, 0), 0);
    const open = sources.reduce((sum, source) => sum + source.counts.unclassified, 0);
    const facts = [info(`${count(sources.length, "Quelle", "Quellen")}, ${count(total, "Objekt", "Objekte")}`)];
    if (total > 0) {
      facts.push(open ? attention(`${open} von ${total} Objekten nicht eingestuft (für die KI gesperrt)`) : ok("Alle Objekte sind eingestuft"));
    }
    if (sources.length > 0) {
      const missing = sources.filter((source) => !source.responsible?.active).map((source) => source.name);
      facts.push(missing.length ? attention(`Ohne zuständige Person: ${names(missing)}`) : ok("Jede Quelle hat eine zuständige Person"));
    }
    return check({
      id: "inventory",
      label: "Inventar",
      info: "Alle Datenquellen und ihre Objekte, z.B. Ordner, Postfächer und Tabellen, mit ihrer Einstufung. Die zuständige Person steht im Popup der Quelle.",
      facts,
      link: "/einstufung",
    });
  }

  function storage(): SecurityCheck {
    return check({
      id: "storage",
      label: "Verschlüsselte Speicherung",
      info: "Data Town verschlüsselt alle Zugangsdaten einzeln. Die übrige Datenbank schützt nur die Verschlüsselung der Serverplatte.",
      facts: [ok("Zugangsdaten verschlüsselt im Tresor (AES-256-GCM)")],
      questions: [5],
    });
  }

  function masterKey(): SecurityCheck {
    return check({
      id: "master-key",
      label: "Schlüsselverwaltung",
      info: "Der Hauptschlüssel des Tresors liegt nie in der Datenbank. Wie er sich wechseln lässt, steht in der Einrichtungsanleitung.",
      facts: [
        ok("Hauptschlüssel liegt nicht in der Datenbank"),
        info(
          instance?.master_key_changed_at
            ? `Zuletzt gewechselt am ${day(instance.master_key_changed_at)}`
            : `Kein Wechsel bekannt, eingerichtet am ${day(instance?.created_at ?? now)}`,
        ),
      ],
      questions: [1],
    });
  }

  function network(): SecurityCheck {
    const limited = activeMcps.filter((mcp) => mcp.allowedNetworks.length > 0).length;
    return check({
      id: "network",
      label: "Netzwerkzugriff",
      info: "Ein MCP lässt sich auf Netze beschränken, z.B. die feste IP der Firma. Sinnvoll ist das bei lokalen KI-Werkzeugen, nicht bei Diensten in der Cloud.",
      facts: [info(activeMcps.length ? `${limited} von ${count(activeMcps.length, "aktivem MCP", "aktiven MCPs")} auf Netze beschränkt` : "Keine aktiven MCPs")],
      questions: [6],
      link: "/bewohner",
    });
  }

  async function backups(): Promise<SecurityCheck> {
    const facts: SecurityFact[] = [];
    if (!config.BACKUP_DIR) {
      facts.push(attention("Kein Verzeichnis für Backups gesetzt (BACKUP_DIR)"));
    } else {
      const files = await listBackups(config.BACKUP_DIR);
      facts.push(
        files[0]
          ? ok(`${count(files.length, "Backup", "Backups")} vor Updates, das neueste vom ${day(files[0].createdAt)}`)
          : info("Noch kein Backup vor einem Update nötig gewesen"),
      );
    }
    facts.push(info(restore ? `Zuletzt ein Backup eingespielt am ${day(restore.restored_at)}` : "Noch nie ein Backup eingespielt"));
    return check({
      id: "backups",
      label: "Backups und Wiederherstellung",
      info: "Vor jeder Änderung an der Datenbank sichert Data Town selbst. Die täglichen Backups des Servers sieht Data Town nicht.",
      facts,
      questions: [2, 3],
    });
  }

  function updates(): SecurityCheck {
    const facts: SecurityFact[] = [];
    if (config.UPDATE_CHECK === false) {
      facts.push(attention(`Version ${config.APP_VERSION}, die Suche nach Updates ist abgeschaltet`));
    } else if (!/^\d+\.\d+\.\d+$/.test(config.APP_VERSION)) {
      facts.push(info(`Version ${config.APP_VERSION} ist keine veröffentlichte Version`));
    } else if (!update?.latest_version) {
      facts.push(info(`Version ${config.APP_VERSION}, noch nicht mit der neuesten verglichen`));
    } else if (isNewer(update.latest_version, config.APP_VERSION)) {
      facts.push(attention(`Version ${config.APP_VERSION}, verfügbar ist ${update.latest_version}${config.DATA_TOWN_MANAGED ? " (der Betreiber spielt Updates ein)" : ""}`));
    } else {
      facts.push(ok(`Version ${config.APP_VERSION} ist aktuell`));
    }
    if (config.UPDATE_CHECK !== false && update?.error) facts.push(attention("Die letzte Suche nach Updates ist gescheitert"));
    return check({
      id: "updates",
      label: "Schwachstellen",
      info: "Ob die neueste Version von Data Town läuft. Schwachstellen im Server selbst sieht Data Town nicht.",
      facts,
      questions: [6],
    });
  }

  function vendors(): SecurityCheck {
    const facts = [
      info(sources.length ? `Quellen: ${names(sources.map((source) => connectorFor(source.kind).label))}` : "Keine Quellen"),
      info(clients.length ? `KI-Werkzeuge: ${names(clients.map((client) => client.name))}` : "Keine KI-Werkzeuge verbunden"),
    ];
    if (notifications.sms.configured) facts.push(info("SMS: seven.io"));
    return check({
      id: "vendors",
      label: "Anbieter",
      info: "Womit Data Town verbunden ist. Die Namen der KI-Werkzeuge sind deren eigene Angabe. Selbst betriebene Server, z.B. die eigene Nextcloud, sind keine Anbieter.",
      facts,
      questions: [12],
    });
  }

  function accessReview(): SecurityCheck {
    const cutoff = now.getTime() - STALE_DAYS * DAY_MS;
    const idle = users.filter((user) => new Date(user.lastLoginAt ?? user.createdAt).getTime() < cutoff).length;
    return check({
      id: "access-review",
      label: "Zugriffsprüfung",
      info: `Alle ${REVIEW_VALID_MONTHS} Monate geht ein Admin die Rechte aller Personen durch. Data Town speichert den geprüften Stand.`,
      facts: [
        !review
          ? attention("Noch nie geprüft")
          : review.expired
            ? attention(`Zuletzt am ${day(review.reviewedAt)} geprüft, fällig seit ${day(review.validUntil)}`)
            : ok(`Geprüft am ${day(review.reviewedAt)} von ${review.reviewedBy}, wieder fällig am ${day(review.validUntil)}`),
        idle ? attention(`${count(idle, "Person", "Personen")} seit über ${STALE_DAYS} Tagen nicht angemeldet`) : ok(`Alle Personen waren in den letzten ${STALE_DAYS} Tagen angemeldet`),
        info(rights?.total ? `${rights.old} von ${count(rights.total, "eigenen Recht", "eigenen Rechten")} älter als ${STALE_DAYS} Tage` : "Keine eigenen Rechte vergeben"),
      ],
      questions: [8],
      link: "/admin/nutzer",
    });
  }
}
