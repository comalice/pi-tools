/**
 * Minimal SMTP mailer for the send_email Pi extension.
 *
 * Reads SMTP_* settings from .env in the Pi working directory. Supports
 * implicit TLS (port 465) and STARTTLS submission (port 587), AUTH PLAIN and
 * AUTH LOGIN, and plain-text UTF-8 messages.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName?: string;
  fromAddress: string;
  timeoutMs: number;
  allowInsecure: boolean;
}

export interface EmailInput {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  body: string;
  replyTo?: string;
}

export interface NormalizedEmail {
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo?: string;
  subject: string;
  body: string;
}

export interface FormattedEmail {
  raw: string;
  envelopeFrom: string;
  envelopeTo: string[];
  messageId: string;
  preview: string;
}

interface SmtpResponse {
  code: number;
  lines: string[];
  text: string;
}

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith("\"") || value.startsWith("'")) {
      const quote = value[0];
      let end = -1;
      for (let i = 1; i < value.length; i++) {
        if (value[i] === quote && value[i - 1] !== "\\") { end = i; break; }
      }
      if (end !== -1) value = value.slice(1, end);
      else value = value.slice(1);
      if (quote === "\"") {
        value = value
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\t/g, "\t")
          .replace(/\\"/g, "\"")
          .replace(/\\\\/g, "\\");
      }
    } else {
      const comment = value.search(/\s+#/);
      if (comment !== -1) value = value.slice(0, comment).trimEnd();
    }
    result[key] = value;
  }
  return result;
}

function parseBool(value: string, key: string): boolean {
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on", "ssl", "tls"].includes(v)) return true;
  if (["0", "false", "no", "off", "starttls", "plain"].includes(v)) return false;
  throw new Error(`${key} must be true/false (or ssl/starttls).`);
}

export function parseMailbox(input: string): { name?: string; address: string } {
  const value = input.trim();
  if (!value) throw new Error("Empty email address.");
  if (/[\r\n\0]/.test(value)) throw new Error("Email address contains a header-control character.");
  let name: string | undefined;
  let address = value;
  const angle = value.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (angle) {
    name = angle[1].trim().replace(/^"(.*)"$/, "$1") || undefined;
    address = angle[2].trim();
  }
  if (!/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(address)) {
    throw new Error(`Invalid email address: ${address}`);
  }
  if (name && /[\r\n\0]/.test(name)) throw new Error("Display name contains a header-control character.");
  return { name, address };
}

export function loadSmtpConfig(cwd: string, envPath?: string): SmtpConfig {
  const file = envPath ?? path.join(cwd, ".env");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(`SMTP config not found: expected ${file} with SMTP_HOST, SMTP_PORT, SMTP_USER, and SMTP_PASS.`);
  }
  const env = parseEnvFile(text);
  const host = env.SMTP_HOST?.trim();
  const user = env.SMTP_USER?.trim();
  const pass = env.SMTP_PASS;
  if (!host) throw new Error(".env is missing SMTP_HOST.");
  if (!user) throw new Error(".env is missing SMTP_USER.");
  if (!pass) throw new Error(".env is missing SMTP_PASS.");
  const portRaw = env.SMTP_PORT?.trim() || "465";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT must be an integer from 1 to 65535.");
  const secure = env.SMTP_SECURE !== undefined && env.SMTP_SECURE.trim() !== ""
    ? parseBool(env.SMTP_SECURE, "SMTP_SECURE")
    : port === 465;
  const fromRaw = env.SMTP_FROM?.trim() || user;
  const from = parseMailbox(fromRaw);
  const fromName = (env.SMTP_FROM_NAME?.trim() || from.name) || undefined;
  const timeoutMs = env.SMTP_TIMEOUT_MS ? Number(env.SMTP_TIMEOUT_MS) : 20_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) throw new Error("SMTP_TIMEOUT_MS must be at least 1000.");
  const allowInsecure = env.SMTP_ALLOW_INSECURE ? parseBool(env.SMTP_ALLOW_INSECURE, "SMTP_ALLOW_INSECURE") : false;
  return {
    host,
    port,
    secure,
    user,
    pass,
    fromName,
    fromAddress: from.address,
    timeoutMs,
    allowInsecure,
  };
}

function addressList(value: string | string[] | undefined, field: string): string[] {
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : value.split(/[;,]/);
  const addresses: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    addresses.push(parseMailbox(trimmed).address);
  }
  if (addresses.length > 50) throw new Error(`${field} has too many recipients (max 50).`);
  return addresses;
}

export function normalizeEmailInput(input: EmailInput): NormalizedEmail {
  const to = addressList(input.to, "to");
  const cc = addressList(input.cc, "cc");
  const bcc = addressList(input.bcc, "bcc");
  if (to.length + cc.length + bcc.length === 0) throw new Error("Email needs at least one recipient.");
  if (!input.subject || !input.subject.trim()) throw new Error("Email subject is required.");
  if (/[\r\n\0]/.test(input.subject)) throw new Error("Email subject cannot contain a newline or control character.");
  if (input.subject.length > 500) throw new Error("Email subject is too long (max 500 characters).");
  if (typeof input.body !== "string" || input.body.length === 0) throw new Error("Email body is required.");
  if (input.body.length > 200_000) throw new Error("Email body is too long (max 200,000 characters).");
  const replyTo = input.replyTo ? parseMailbox(input.replyTo).address : undefined;
  return { to, cc, bcc, replyTo, subject: input.subject, body: input.body };
}

function encodeHeaderValue(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error("Header value contains a control character.");
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function formatDisplayName(name: string): string {
  if (/[\r\n\0]/.test(name)) throw new Error("Display name contains a control character.");
  // eslint-disable-next-line no-control-regex
  if (!/^[\x20-\x7e]*$/.test(name)) return encodeHeaderValue(name);
  return `"${name.replace(/(["\\])/g, "\\$1")}"`;
}

function formatMailbox(name: string | undefined, address: string): string {
  return name ? `${formatDisplayName(name)} <${address}>` : address;
}

function wrapBase64(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  const lines = b64.match(/.{1,76}/g) ?? [];
  return lines.join("\r\n");
}

export function formatEmail(config: SmtpConfig, input: EmailInput): FormattedEmail {
  const msg = normalizeEmailInput(input);
  const from = formatMailbox(config.fromName, config.fromAddress);
  const allRecipients = [...msg.to, ...msg.cc, ...msg.bcc];
  const domain = config.fromAddress.split("@")[1] || "localhost";
  const messageId = `<${randomUUID()}@${domain}>`;
  const headers = [
    `From: ${from}`,
    `To: ${msg.to.join(", ")}`,
    ...(msg.cc.length ? [`Cc: ${msg.cc.join(", ")}`] : []),
    ...(msg.replyTo ? [`Reply-To: ${msg.replyTo}`] : []),
    `Subject: ${encodeHeaderValue(msg.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = wrapBase64(msg.body);
  const raw = `${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
  const previewLines = [
    `From: ${from}`,
    `To: ${msg.to.join(", ")}`,
    ...(msg.cc.length ? [`Cc: ${msg.cc.join(", ")}`] : []),
    ...(msg.bcc.length ? [`Bcc: ${msg.bcc.join(", ")}`] : []),
    ...(msg.replyTo ? [`Reply-To: ${msg.replyTo}`] : []),
    `Subject: ${msg.subject}`,
    "",
    msg.body,
  ];
  return {
    raw,
    envelopeFrom: config.fromAddress,
    envelopeTo: allRecipients,
    messageId,
    preview: previewLines.join("\n"),
  };
}

class SmtpReader {
  private buffer = "";
  private lines: string[] = [];
  private responses: SmtpResponse[] = [];
  private waiter?: { resolve: (r: SmtpResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
  private failure?: Error;

  private readonly onData = (chunk: Buffer) => this.handleData(chunk);
  private readonly onError = (err: Error) => this.fail(err);
  private readonly onClose = () => this.fail(new Error("SMTP connection closed unexpectedly."));

  private readonly socket: net.Socket;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  detach() {
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
  }

  private handleData(chunk: Buffer) {
    this.buffer += chunk.toString("utf8");
    while (true) {
      const idx = this.buffer.indexOf("\r\n");
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const code = Number(line.slice(0, 3));
        const response: SmtpResponse = { code, lines: this.lines, text: this.lines.join("\n") };
        this.lines = [];
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = undefined;
          clearTimeout(w.timer);
          w.resolve(response);
        } else {
          this.responses.push(response);
        }
      }
    }
  }

  private fail(err: Error) {
    if (this.failure) return;
    this.failure = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  read(timeoutMs: number): Promise<SmtpResponse> {
    if (this.responses.length) return Promise.resolve(this.responses.shift()!);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<SmtpResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        reject(new Error("Timed out waiting for SMTP server response."));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }
}

async function waitForConnect(socket: net.Socket, event: "connect" | "secureConnect", timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off(event, onReady);
      socket.off("error", onError);
      if (err) reject(err); else resolve();
    };
    const onReady = () => finish();
    const onError = (err: Error) => finish(err);
    const timer = setTimeout(() => finish(new Error("Timed out connecting to SMTP server.")), timeoutMs);
    socket.once(event, onReady);
    socket.once("error", onError);
  });
}

async function command(
  socket: net.Socket,
  reader: SmtpReader,
  line: string,
  expected: number[],
  label: string,
  timeoutMs: number,
): Promise<SmtpResponse> {
  socket.write(`${line}\r\n`);
  const response = await reader.read(timeoutMs);
  if (!expected.includes(response.code)) {
    throw new Error(`SMTP ${label} failed: ${response.code} ${response.lines.join(" ")}`);
  }
  return response;
}

function authMechanisms(caps: string[]): Set<string> {
  const mechanisms = new Set<string>();
  for (const cap of caps) {
    const match = cap.match(/^AUTH[ =](.+)$/);
    if (match) {
      for (const m of match[1].split(/\s+/)) if (m) mechanisms.add(m.toUpperCase());
    }
  }
  return mechanisms;
}

export interface SendResult {
  messageId: string;
  recipients: string[];
  response: string;
}

export async function sendSmtpMail(config: SmtpConfig, input: EmailInput): Promise<SendResult> {
  const formatted = formatEmail(config, input);
  let socket: net.Socket;
  if (config.secure) {
    socket = tls.connect({ host: config.host, port: config.port, servername: config.host, rejectUnauthorized: true });
  } else {
    socket = net.connect({ host: config.host, port: config.port });
  }
  socket.setTimeout(config.timeoutMs, () => socket.destroy(new Error("SMTP connection timed out.")));
  let reader: SmtpReader | undefined;
  try {
    reader = new SmtpReader(socket);
    if (config.secure) await waitForConnect(socket, "secureConnect", config.timeoutMs);
    else await waitForConnect(socket, "connect", config.timeoutMs);

    const greeting = await reader.read(config.timeoutMs);
    if (greeting.code !== 220) throw new Error(`SMTP server rejected connection: ${greeting.code} ${greeting.lines.join(" ")}`);

    const clientName = (os.hostname().replace(/[^A-Za-z0-9.-]/g, "") || "pi.local");
    let ehlo = await command(socket, reader, `EHLO ${clientName}`, [250], "EHLO", config.timeoutMs);
    let caps = ehlo.lines.map((l) => l.slice(4).trim().toUpperCase());

    if (!config.secure) {
      const offersStartTls = caps.some((c) => c === "STARTTLS");
      if (offersStartTls) {
        await command(socket, reader, "STARTTLS", [220], "STARTTLS", config.timeoutMs);
        reader.detach();
        const plainSocket = socket;
        socket = tls.connect({ socket: plainSocket, servername: config.host, rejectUnauthorized: true });
        socket.setTimeout(config.timeoutMs, () => socket.destroy(new Error("SMTP connection timed out.")));
        reader = new SmtpReader(socket);
        await waitForConnect(socket, "secureConnect", config.timeoutMs);
        ehlo = await command(socket, reader, `EHLO ${clientName}`, [250], "EHLO", config.timeoutMs);
        caps = ehlo.lines.map((l) => l.slice(4).trim().toUpperCase());
      } else if (!config.allowInsecure) {
        throw new Error("SMTP server does not advertise STARTTLS; refusing to send credentials in plaintext.");
      }
    }

    const mechs = authMechanisms(caps);
    if (mechs.has("PLAIN")) {
      const token = Buffer.from(`\0${config.user}\0${config.pass}`, "utf8").toString("base64");
      await command(socket, reader, `AUTH PLAIN ${token}`, [235], "AUTH PLAIN", config.timeoutMs);
    } else if (mechs.has("LOGIN")) {
      await command(socket, reader, "AUTH LOGIN", [334], "AUTH LOGIN", config.timeoutMs);
      await command(socket, reader, Buffer.from(config.user, "utf8").toString("base64"), [334], "AUTH LOGIN username", config.timeoutMs);
      await command(socket, reader, Buffer.from(config.pass, "utf8").toString("base64"), [235], "AUTH LOGIN password", config.timeoutMs);
    } else {
      throw new Error("SMTP server does not advertise AUTH PLAIN or AUTH LOGIN.");
    }

    await command(socket, reader, `MAIL FROM:<${formatted.envelopeFrom}>`, [250], "MAIL FROM", config.timeoutMs);
    for (const rcpt of formatted.envelopeTo) {
      await command(socket, reader, `RCPT TO:<${rcpt}>`, [250, 251], "RCPT TO", config.timeoutMs);
    }
    await command(socket, reader, "DATA", [354], "DATA", config.timeoutMs);
    const dotStuffed = formatted.raw.split("\r\n").map((line) => (line.startsWith(".") ? `.${line}` : line)).join("\r\n");
    socket.write(`${dotStuffed}.\r\n`);
    const dataResponse = await reader.read(config.timeoutMs);
    if (dataResponse.code !== 250) throw new Error(`SMTP message rejected: ${dataResponse.code} ${dataResponse.lines.join(" ")}`);

    try {
      socket.write("QUIT\r\n");
      await reader.read(config.timeoutMs);
    } catch {
      // Some servers close immediately after QUIT; message was already accepted.
    }
    return {
      messageId: formatted.messageId,
      recipients: formatted.envelopeTo,
      response: dataResponse.lines.join(" "),
    };
  } finally {
    reader?.detach();
    socket.destroy();
  }
}
