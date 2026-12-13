import net from "node:net";

/**
 * Nachgebauter IMAP-Server für Tests (unverschlüsselt, nur 127.0.0.1). Kann genau so viel, wie data-town mit
 * imapflow braucht: Anmeldung per LOGIN und AUTHENTICATE PLAIN (auch mit Master-User als authzid oder in der
 * Dovecot-Form „postfach*master“), LIST, STATUS, SELECT/EXAMINE, UID SEARCH, UID FETCH, UID STORE, UID MOVE, APPEND.
 * Jeder Befehl wird mitgeschrieben, damit Tests prüfen können, was data-town beim Server getan hat.
 */

export interface FakeMessage {
  uid: number;
  flags: Set<string>;
  internalDate: Date;
  raw: Buffer;
}

export interface FakeFolder {
  specialUse?: string;
  uidValidity: number;
  uidNext: number;
  messages: FakeMessage[];
}

export interface FakeMailbox {
  /** Eigenes Passwort (Zugangsart C). */
  password?: string;
  folders: Map<string, FakeFolder>;
}

export interface FakeImap {
  port: number;
  state: {
    master: { user: string; password: string };
    mailboxes: Map<string, FakeMailbox>;
  };
  /** Mitgeschriebene Befehle: Postfach (nach der Anmeldung), Befehl, Argumente als Text. */
  commands: { mailbox: string | null; command: string; args: string }[];
  logins: { mailbox: string; via: "master" | "password" }[];
  close(): Promise<void>;
}

export function mail(input: { from: string; to: string; subject: string; body: string; date?: string; messageId?: string; extraHeaders?: string[]; attachment?: { name: string; type: string; content: string } }): Buffer {
  const date = input.date ?? "Fri, 11 Dec 2026 09:30:00 +0100";
  const id = input.messageId ?? `<${Math.random().toString(36).slice(2)}@kunde.test>`;
  const head = [`From: ${input.from}`, `To: ${input.to}`, `Subject: ${input.subject}`, `Date: ${date}`, `Message-ID: ${id}`, "MIME-Version: 1.0", ...(input.extraHeaders ?? [])];
  if (!input.attachment) {
    return Buffer.from(`${head.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${input.body}\r\n`, "utf8");
  }
  const boundary = "----=_dt_test";
  const parts = [
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${input.body}\r\n`,
    `--${boundary}\r\nContent-Type: ${input.attachment.type}\r\nContent-Disposition: attachment; filename="${input.attachment.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(input.attachment.content).toString("base64")}\r\n`,
    `--${boundary}--\r\n`,
  ];
  return Buffer.from(`${head.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts.join("")}`, "utf8");
}

export function folder(specialUse?: string, messages: { raw: Buffer; flags?: string[]; date?: Date }[] = []): FakeFolder {
  return {
    specialUse,
    uidValidity: 1,
    uidNext: messages.length + 1,
    messages: messages.map((message, index) => ({
      uid: index + 1,
      flags: new Set(message.flags ?? []),
      internalDate: message.date ?? new Date(Date.UTC(2026, 11, 1 + index, 9)),
      raw: message.raw,
    })),
  };
}

// ---- Befehle lesen ---------------------------------------------------------------------------------------------

type Token = string | { quoted: string } | Token[] | { literal: Buffer } | null;

function tokenize(segments: (string | Buffer)[]): Token[] {
  const root: Token[] = [];
  const stack: Token[][] = [root];
  for (const segment of segments) {
    if (Buffer.isBuffer(segment)) {
      stack[stack.length - 1]!.push({ literal: segment });
      continue;
    }
    let i = 0;
    const text = segment;
    while (i < text.length) {
      const char = text[i]!;
      if (char === " ") {
        i += 1;
      } else if (char === "(") {
        const list: Token[] = [];
        stack[stack.length - 1]!.push(list);
        stack.push(list);
        i += 1;
      } else if (char === ")") {
        if (stack.length > 1) stack.pop();
        i += 1;
      } else if (char === '"') {
        let value = "";
        i += 1;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\") i += 1;
          value += text[i] ?? "";
          i += 1;
        }
        i += 1;
        stack[stack.length - 1]!.push({ quoted: value });
      } else if (/^\{\d+\+?\}$/.test(text.slice(i))) {
        // Platzhalter für ein Literal am Zeilenende; das Literal folgt als eigenes Segment.
        i = text.length;
      } else {
        let value = "";
        let depth = 0;
        while (i < text.length) {
          const current = text[i]!;
          if (current === "[") depth += 1;
          if (current === "]") depth -= 1;
          if (depth === 0 && (current === " " || current === "(" || current === ")")) break;
          value += current;
          i += 1;
        }
        stack[stack.length - 1]!.push(value.toUpperCase() === "NIL" ? null : value);
      }
    }
  }
  return root;
}

const str = (token: Token | undefined): string =>
  token === null || token === undefined ? "" : typeof token === "string" ? token : Array.isArray(token) ? "" : "quoted" in token ? token.quoted : token.literal.toString("utf8");

const quote = (value: string) => `"${value.replace(/(["\\])/g, "\\$1")}"`;

function parseSet(set: string, max: number): (value: number) => boolean {
  const ranges = set.split(",").map((part) => {
    const [a, b] = part.split(":");
    const start = a === "*" ? max : Number(a);
    const end = b === undefined ? start : b === "*" ? max : Number(b);
    return [Math.min(start, end), Math.max(start, end)] as const;
  });
  return (value) => ranges.some(([start, end]) => value >= start && value <= end);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function imapDate(value: string): Date {
  const [day, month, year] = value.split("-");
  return new Date(Date.UTC(Number(year), MONTHS.indexOf(month!), Number(day)));
}

function internalDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getUTCDate())}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

function splitMessage(raw: Buffer): { header: string; body: string } {
  const text = raw.toString("utf8");
  const index = text.indexOf("\r\n\r\n");
  return index < 0 ? { header: text, body: "" } : { header: text.slice(0, index + 2), body: text.slice(index + 4) };
}

function headerValue(raw: Buffer, name: string): string {
  const { header } = splitMessage(raw);
  const match = new RegExp(`^${name}:([^\\r\\n]*(?:\\r\\n[ \\t][^\\r\\n]*)*)`, "im").exec(header);
  return match ? match[1]!.replace(/\r\n[ \t]/g, " ").trim() : "";
}

function headerFields(raw: Buffer, names: string[]): Buffer {
  const { header } = splitMessage(raw);
  const lines = header.split("\r\n");
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const out: string[] = [];
  let keep = false;
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      if (keep) out.push(line);
      continue;
    }
    keep = wanted.has(line.split(":")[0]!.trim().toLowerCase());
    if (keep) out.push(line);
  }
  return Buffer.from(`${out.join("\r\n")}\r\n\r\n`, "utf8");
}

function matches(message: FakeMessage, criteria: Token[], all: FakeMessage[]): boolean {
  let i = 0;
  const next = (): boolean => {
    const token = criteria[i++];
    if (Array.isArray(token)) return token.length === 0 || matches(message, token, all);
    const key = str(token).toUpperCase();
    const arg = () => str(criteria[i++]);
    const contains = (value: string, needle: string) => value.toLowerCase().includes(needle.toLowerCase());
    switch (key) {
      case "ALL":
        return true;
      case "SEEN":
        return message.flags.has("\\Seen");
      case "UNSEEN":
        return !message.flags.has("\\Seen");
      case "FLAGGED":
        return message.flags.has("\\Flagged");
      case "UNFLAGGED":
        return !message.flags.has("\\Flagged");
      case "DELETED":
        return message.flags.has("\\Deleted");
      case "UNDELETED":
        return !message.flags.has("\\Deleted");
      case "FROM":
      case "TO":
      case "CC":
      case "SUBJECT":
        return contains(headerValue(message.raw, key.charAt(0) + key.slice(1).toLowerCase()), arg());
      case "BODY":
        return contains(splitMessage(message.raw).body, arg());
      case "TEXT":
        return contains(message.raw.toString("utf8"), arg());
      case "SINCE":
        return message.internalDate >= imapDate(arg());
      case "BEFORE":
        return message.internalDate < imapDate(arg());
      case "UID":
        return parseSet(arg(), Math.max(0, ...all.map((m) => m.uid)))(message.uid);
      case "NOT":
        return !next();
      case "OR": {
        const a = next();
        const b = next();
        return a || b;
      }
      default:
        return true;
    }
  };
  let result = true;
  while (i < criteria.length) result = next() && result;
  return result;
}

const CAPABILITIES = "IMAP4rev1 AUTH=PLAIN SPECIAL-USE MOVE UIDPLUS";

export async function startFakeImap(): Promise<FakeImap> {
  const state: FakeImap["state"] = { master: { user: "dt-master", password: "master-geheim" }, mailboxes: new Map() };
  const commands: FakeImap["commands"] = [];
  const logins: FakeImap["logins"] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let user: string | null = null;
    let selected: { name: string; folder: FakeFolder; readOnly: boolean } | null = null;
    let buffer = Buffer.alloc(0);
    let segments: (string | Buffer)[] = [];
    let literal: { size: number } | null = null;
    let pendingAuth: { tag: string } | null = null;
    const send = (line: string | Buffer) => socket.write(line);

    const login = (authzid: string, authcid: string, password: string): boolean => {
      if (authcid === state.master.user && password === state.master.password) {
        if (!authzid || !state.mailboxes.has(authzid.toLowerCase())) return false;
        user = authzid.toLowerCase();
        logins.push({ mailbox: user, via: "master" });
        return true;
      }
      const box = state.mailboxes.get(authcid.toLowerCase());
      if (!box?.password || box.password !== password || (authzid && authzid.toLowerCase() !== authcid.toLowerCase())) return false;
      user = authcid.toLowerCase();
      logins.push({ mailbox: user, via: "password" });
      return true;
    };

    const mailbox = () => state.mailboxes.get(user!)!;

    const listLine = (name: string, folderValue: FakeFolder | null) =>
      `* LIST (${["\\HasNoChildren", ...(folderValue?.specialUse ? [folderValue.specialUse] : [])].join(" ")}) "/" ${quote(name)}\r\n`;

    const fetchLine = (seq: number, message: FakeMessage, items: Token[]): Buffer => {
      const parts: Buffer[] = [];
      for (const item of items) {
        const name = str(item).toUpperCase();
        if (name === "UID") parts.push(Buffer.from(`UID ${message.uid}`));
        else if (name === "FLAGS") parts.push(Buffer.from(`FLAGS (${[...message.flags].join(" ")})`));
        else if (name === "RFC822.SIZE") parts.push(Buffer.from(`RFC822.SIZE ${message.raw.length}`));
        else if (name === "INTERNALDATE") parts.push(Buffer.from(`INTERNALDATE "${internalDate(message.internalDate)}"`));
        else if (name.startsWith("BODY.PEEK[") || name.startsWith("BODY[")) {
          const raw = str(item);
          const section = raw.slice(raw.indexOf("[") + 1, raw.lastIndexOf("]"));
          let data = message.raw;
          if (/^HEADER\.FIELDS/i.test(section)) {
            const names = section.slice(section.indexOf("(") + 1, section.lastIndexOf(")")).split(/\s+/).filter(Boolean);
            data = headerFields(message.raw, names);
          } else if (/^HEADER$/i.test(section)) data = Buffer.from(splitMessage(message.raw).header + "\r\n");
          else if (/^TEXT$/i.test(section)) data = Buffer.from(splitMessage(message.raw).body);
          if (name.startsWith("BODY[") && selected && !selected.readOnly) message.flags.add("\\Seen");
          parts.push(Buffer.concat([Buffer.from(`BODY[${section}] {${data.length}}\r\n`), data]));
        }
      }
      const joined: Buffer[] = [];
      parts.forEach((part, index) => {
        if (index > 0) joined.push(Buffer.from(" "));
        joined.push(part);
      });
      return Buffer.concat([Buffer.from(`* ${seq} FETCH (`), ...joined, Buffer.from(")\r\n")]);
    };

    const handle = (tag: string, words: Token[]) => {
      let command = str(words[0]).toUpperCase();
      let args = words.slice(1);
      let uidMode = false;
      if (command === "UID") {
        uidMode = true;
        command = str(args[0]).toUpperCase();
        args = args.slice(1);
      }
      commands.push({ mailbox: user, command: uidMode ? `UID ${command}` : command, args: args.map((arg) => (Array.isArray(arg) ? "(…)" : str(arg))).join(" ").slice(0, 300) });
      const ok = (text = "Done") => send(`${tag} OK ${text}\r\n`);
      const no = (text = "Failed") => send(`${tag} NO ${text}\r\n`);
      const bad = (text = "Bad command") => send(`${tag} BAD ${text}\r\n`);

      if (command === "CAPABILITY") {
        send(`* CAPABILITY ${CAPABILITIES}\r\n`);
        return ok();
      }
      if (command === "NOOP") return ok();
      if (command === "LOGOUT") {
        send("* BYE Bye\r\n");
        ok();
        socket.end();
        return;
      }
      if (command === "LOGIN") {
        const name = str(args[0]);
        const password = str(args[1]);
        const [box, master] = name.includes("*") ? name.split("*") : [name, null];
        const done = master ? master === state.master.user && login(box!, master, password) : login("", name, password);
        return done ? ok(`[CAPABILITY ${CAPABILITIES}] Logged in`) : no("[AUTHENTICATIONFAILED] Authentication failed.");
      }
      if (command === "AUTHENTICATE") {
        if (str(args[0]).toUpperCase() !== "PLAIN") return no("Unsupported mechanism");
        const finish = (payload: string) => {
          const [authzid = "", authcid = "", password = ""] = Buffer.from(payload, "base64").toString("utf8").split("\0");
          if (login(authzid, authcid, password)) ok(`[CAPABILITY ${CAPABILITIES}] Logged in`);
          else no("[AUTHENTICATIONFAILED] Authentication failed.");
        };
        if (args[1] !== undefined) return finish(str(args[1]));
        pendingAuth = { tag };
        (socket as net.Socket & { finishAuth?: (payload: string) => void }).finishAuth = finish;
        send("+ \r\n");
        return;
      }
      if (!user) return bad("Not authenticated");

      if (command === "NAMESPACE") {
        send('* NAMESPACE (("" "/")) NIL NIL\r\n');
        return ok();
      }
      if (command === "ENABLE" || command === "ID") return ok();
      if (command === "LIST" || command === "LSUB" || command === "XLIST") {
        const pattern = str(args[1]);
        if (pattern === "") {
          send('* LIST (\\Noselect) "/" ""\r\n');
          return ok();
        }
        const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/%/g, "[^/]*")}$`, "i");
        for (const [name, value] of mailbox().folders) if (regex.test(name)) send(command === "LSUB" ? listLine(name, value).replace("* LIST", "* LSUB") : listLine(name, value));
        return ok();
      }
      if (command === "STATUS") {
        const name = str(args[0]);
        const value = mailbox().folders.get(name);
        if (!value) return no("Mailbox doesn't exist");
        const unseen = value.messages.filter((message) => !message.flags.has("\\Seen")).length;
        send(`* STATUS ${quote(name)} (MESSAGES ${value.messages.length} UNSEEN ${unseen} UIDNEXT ${value.uidNext} UIDVALIDITY ${value.uidValidity})\r\n`);
        return ok();
      }
      if (command === "SELECT" || command === "EXAMINE") {
        const name = str(args[0]);
        const value = mailbox().folders.get(name);
        if (!value) return no("Mailbox doesn't exist");
        selected = { name, folder: value, readOnly: command === "EXAMINE" };
        send("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n");
        send("* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] Flags permitted.\r\n");
        send(`* ${value.messages.length} EXISTS\r\n* 0 RECENT\r\n`);
        send(`* OK [UIDVALIDITY ${value.uidValidity}] UIDs valid\r\n* OK [UIDNEXT ${value.uidNext}] Predicted next UID\r\n`);
        return ok(`[${command === "EXAMINE" ? "READ-ONLY" : "READ-WRITE"}] ${command} completed`);
      }
      if (command === "CLOSE" || command === "UNSELECT") {
        selected = null;
        return ok();
      }
      if (command === "APPEND") {
        const name = str(args[0]);
        const value = mailbox().folders.get(name);
        if (!value) return no("[TRYCREATE] Mailbox doesn't exist");
        const flags = args.find((arg) => Array.isArray(arg)) as Token[] | undefined;
        const raw = args.find((arg) => arg && typeof arg === "object" && !Array.isArray(arg) && "literal" in arg) as { literal: Buffer } | undefined;
        if (!raw) return bad("Missing message");
        const uid = value.uidNext++;
        value.messages.push({ uid, flags: new Set((flags ?? []).map(str)), internalDate: new Date(), raw: raw.literal });
        return ok(`[APPENDUID ${value.uidValidity} ${uid}] Append completed`);
      }
      if (!selected) return bad("No mailbox selected");
      const messages = selected.folder.messages;
      const maxUid = Math.max(0, ...messages.map((message) => message.uid));
      const pick = (set: string) => {
        const inSet = parseSet(set, uidMode ? maxUid : messages.length);
        return messages.map((message, index) => ({ message, seq: index + 1 })).filter(({ message, seq }) => inSet(uidMode ? message.uid : seq));
      };
      if (command === "SEARCH") {
        let criteria = args;
        if (str(criteria[0]).toUpperCase() === "CHARSET") criteria = criteria.slice(2);
        const found = messages.map((message, index) => ({ message, seq: index + 1 })).filter(({ message }) => matches(message, criteria, messages));
        send(`* SEARCH${found.map(({ message, seq }) => ` ${uidMode ? message.uid : seq}`).join("")}\r\n`);
        return ok();
      }
      if (command === "FETCH") {
        const items = Array.isArray(args[1]) ? (args[1] as Token[]) : [args[1] ?? null];
        if (uidMode && !items.some((item) => str(item).toUpperCase() === "UID")) items.unshift("UID");
        for (const { message, seq } of pick(str(args[0]))) send(fetchLine(seq, message, items));
        return ok();
      }
      if (command === "STORE") {
        if (selected.readOnly) return no("Read-only");
        const mode = str(args[1]).toUpperCase();
        const flags = (Array.isArray(args[2]) ? (args[2] as Token[]) : [args[2] ?? null]).map(str);
        for (const { message, seq } of pick(str(args[0]))) {
          if (mode.startsWith("+")) flags.forEach((flag) => message.flags.add(flag));
          else if (mode.startsWith("-")) flags.forEach((flag) => message.flags.delete(flag));
          else message.flags = new Set(flags);
          if (!mode.endsWith(".SILENT")) send(`* ${seq} FETCH (UID ${message.uid} FLAGS (${[...message.flags].join(" ")}))\r\n`);
        }
        return ok();
      }
      if (command === "MOVE" || command === "COPY") {
        if (selected.readOnly && command === "MOVE") return no("Read-only");
        const target = mailbox().folders.get(str(args[1]));
        if (!target) return no("[TRYCREATE] Mailbox doesn't exist");
        const chosen = pick(str(args[0]));
        const from: number[] = [];
        const to: number[] = [];
        for (const { message } of chosen) {
          const uid = target.uidNext++;
          target.messages.push({ uid, flags: new Set(message.flags), internalDate: message.internalDate, raw: message.raw });
          from.push(message.uid);
          to.push(uid);
        }
        if (command === "MOVE") {
          send(`* OK [COPYUID ${target.uidValidity} ${from.join(",")} ${to.join(",")}] Moved\r\n`);
          for (const { seq } of [...chosen].reverse()) send(`* ${seq} EXPUNGE\r\n`);
          selected.folder.messages = messages.filter((message) => !from.includes(message.uid));
          return ok("Move completed");
        }
        return ok(`[COPYUID ${target.uidValidity} ${from.join(",")} ${to.join(",")}] Copy completed`);
      }
      return bad(`Unknown command ${command}`);
    };

    const processLine = (line: string) => {
      if (pendingAuth) {
        const finish = (socket as net.Socket & { finishAuth?: (payload: string) => void }).finishAuth!;
        pendingAuth = null;
        finish(line.trim());
        return;
      }
      const match = /\{(\d+)(\+?)\}$/.exec(line);
      segments.push(line);
      if (match) {
        literal = { size: Number(match[1]) };
        if (!match[2]) send("+ Ready for literal data\r\n");
        return;
      }
      const all = segments;
      segments = [];
      const first = typeof all[0] === "string" ? all[0] : "";
      const space = first.indexOf(" ");
      const tag = space < 0 ? first : first.slice(0, space);
      const rest: (string | Buffer)[] = [space < 0 ? "" : first.slice(space + 1), ...all.slice(1)];
      try {
        handle(tag, tokenize(rest));
      } catch (error) {
        send(`${tag} BAD ${error instanceof Error ? error.message : "error"}\r\n`);
      }
    };

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (literal) {
          if (buffer.length < literal.size) return;
          segments.push(buffer.subarray(0, literal.size));
          buffer = buffer.subarray(literal.size);
          literal = null;
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString("utf8");
        buffer = buffer.subarray(end + 2);
        processLine(line);
      }
    });
    send(`* OK [CAPABILITY ${CAPABILITIES}] Fake IMAP ready\r\n`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : 0,
    state,
    commands,
    logins,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
