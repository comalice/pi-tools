import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import registerEmailExtension from "../extensions/smtp-email.ts";
import {
  formatEmail,
  loadSmtpConfig,
  normalizeEmailInput,
  parseEnvFile,
  parseMailbox,
  sendSmtpMail,
  type SmtpConfig,
} from "../src/smtp-email.ts";

const tempDirs: string[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-smtp-email-"));
  tempDirs.push(dir);
  return dir;
}

function baseConfig(overrides: Partial<SmtpConfig> = {}): SmtpConfig {
  return {
    host: "127.0.0.1",
    port: 2525,
    secure: false,
    user: "sender@example.com",
    pass: "app-password",
    fromName: "Albert Latham",
    fromAddress: "sender@example.com",
    timeoutMs: 5000,
    allowInsecure: true,
    ...overrides,
  };
}

interface FakeMail {
  auth: string;
  from: string;
  recipients: string[];
  raw: string;
}

async function fakeSmtpServer(options: { mechanisms?: string[]; startTls?: boolean } = {}): Promise<{ port: number; messages: FakeMail[] }> {
  const mechanisms = options.mechanisms ?? ["PLAIN", "LOGIN"];
  const messages: FakeMail[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    let inData = false;
    let data = "";
    let auth = "";
    let from = "";
    let loginUser = "";
    let loginPass = "";
    let loginState = 0;
    const recipients: string[] = [];
    socket.write("220 test ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          messages.push({ auth, from, recipients: [...recipients], raw: data });
          data = "";
          socket.write("250 2.0.0 queued\r\n");
          continue;
        }
        const idx = buffer.indexOf("\r\n");
        if (idx === -1) return;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (line.startsWith("EHLO")) {
          const caps = [`AUTH ${mechanisms.join(" ")}`, ...(options.startTls ? ["STARTTLS"] : [])];
          socket.write(`250-test.local\r\n${caps.map((c, i) => `250${i === caps.length - 1 ? " " : "-"}${c}`).join("\r\n")}\r\n`);
        } else if (loginState === 1) {
          loginUser = Buffer.from(line, "base64").toString("utf8");
          loginState = 2;
          socket.write("334 UGFzc3dvcmQ6\r\n");
        } else if (loginState === 2) {
          loginPass = Buffer.from(line, "base64").toString("utf8");
          loginState = 0;
          auth = `LOGIN ${loginUser} ${loginPass}`;
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (line.startsWith("AUTH PLAIN ")) {
          auth = line;
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (line === "AUTH LOGIN") {
          loginState = 1;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (line.startsWith("MAIL FROM:")) {
          from = line;
          socket.write("250 2.1.0 OK\r\n");
        } else if (line.startsWith("RCPT TO:")) {
          recipients.push(line);
          socket.write("250 2.1.5 OK\r\n");
        } else if (line === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (line === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("500 5.5.1 Unknown command\r\n");
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return { port: address.port, messages };
}

describe("parseEnvFile", () => {
  it("parses comments, export, quotes, escapes, and inline comments", () => {
    const env = parseEnvFile([
      "# comment",
      "SMTP_HOST=smtp.fastmail.com",
      "export SMTP_PORT=465 # implicit TLS",
      "SMTP_USER=\"me@albertlatham.com\"",
      "SMTP_PASS='app password # not a comment'",
      "SMTP_FROM=\"Albert Latham <me@albertlatham.com>\"",
      "IGNORED LINE",
    ].join("\n"));
    assert.equal(env.SMTP_HOST, "smtp.fastmail.com");
    assert.equal(env.SMTP_PORT, "465");
    assert.equal(env.SMTP_USER, "me@albertlatham.com");
    assert.equal(env.SMTP_PASS, "app password # not a comment");
    assert.equal(env.SMTP_FROM, "Albert Latham <me@albertlatham.com>");
  });
});

describe("loadSmtpConfig", () => {
  it("reads .env from the working directory and derives secure default from port", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, ".env"), [
      "SMTP_HOST=smtp.fastmail.com",
      "SMTP_PORT=465",
      "SMTP_USER=me@albertlatham.com",
      "SMTP_PASS=secret",
      "SMTP_FROM=\"Albert Latham <me@albertlatham.com>\"",
    ].join("\n"));
    const config = loadSmtpConfig(cwd);
    assert.equal(config.host, "smtp.fastmail.com");
    assert.equal(config.port, 465);
    assert.equal(config.secure, true);
    assert.equal(config.fromName, "Albert Latham");
    assert.equal(config.fromAddress, "me@albertlatham.com");
    assert.equal(config.allowInsecure, false);
  });

  it("supports STARTTLS config and missing-file errors", async () => {
    const cwd = await tempDir();
    assert.throws(() => loadSmtpConfig(cwd), /SMTP config not found/);
    await fs.writeFile(path.join(cwd, ".env"), [
      "SMTP_HOST=smtp.fastmail.com",
      "SMTP_PORT=587",
      "SMTP_SECURE=false",
      "SMTP_USER=me@albertlatham.com",
      "SMTP_PASS=secret",
    ].join("\n"));
    const config = loadSmtpConfig(cwd);
    assert.equal(config.port, 587);
    assert.equal(config.secure, false);
    assert.equal(config.fromAddress, "me@albertlatham.com");
  });
});

describe("addresses and formatting", () => {
  it("parses mailbox display names and rejects invalid input", () => {
    assert.deepEqual(parseMailbox("Albert Latham <me@example.com>"), { name: "Albert Latham", address: "me@example.com" });
    assert.deepEqual(parseMailbox("me@example.com"), { name: undefined, address: "me@example.com" });
    assert.throws(() => parseMailbox("not-an-email"), /Invalid email/);
    assert.throws(() => parseMailbox("bad\r\nBcc: x@example.com"), /control/);
    assert.throws(() => normalizeEmailInput({ to: "a@example.com", subject: "hi\nthere", body: "x" }), /newline/);
    assert.throws(() => normalizeEmailInput({ to: "a@example.com", subject: "hi", body: "" }), /body is required/);
  });

  it("formats headers, omits Bcc from headers, and base64 encodes UTF-8 body", () => {
    const formatted = formatEmail(baseConfig(), {
      to: "to@example.com",
      cc: ["cc@example.com"],
      bcc: ["hidden@example.com"],
      subject: "Report ✓ ready",
      body: "Line one\nLine ✓ two",
      replyTo: "reply@example.com",
    });
    assert.match(formatted.raw, /From: "Albert Latham" <sender@example.com>\r\n/);
    assert.match(formatted.raw, /To: to@example.com\r\n/);
    assert.match(formatted.raw, /Cc: cc@example.com\r\n/);
    assert.match(formatted.raw, /Reply-To: reply@example.com\r\n/);
    assert.match(formatted.raw, /Subject: =\?UTF-8\?B\?/);
    assert.doesNotMatch(formatted.raw, /hidden@example.com/);
    assert.deepEqual(formatted.envelopeTo, ["to@example.com", "cc@example.com", "hidden@example.com"]);
    const bodyPart = formatted.raw.split("\r\n\r\n")[1];
    const decoded = Buffer.from(bodyPart.replace(/\r\n/g, ""), "base64").toString("utf8");
    assert.equal(decoded, "Line one\nLine ✓ two");
    assert.match(formatted.preview, /Bcc: hidden@example.com/);
  });
});

describe("sendSmtpMail", () => {
  it("sends via plaintext SMTP when explicitly allowed for local testing", async () => {
    const { port, messages } = await fakeSmtpServer();
    const result = await sendSmtpMail(baseConfig({ port }), {
      to: ["to@example.com"],
      cc: "cc@example.com",
      bcc: ["hidden@example.com"],
      subject: "Hello",
      body: "Body text",
    });
    assert.equal(messages.length, 1);
    const mail = messages[0];
    assert.equal(mail.auth, `AUTH PLAIN ${Buffer.from("\0sender@example.com\0app-password").toString("base64")}`);
    assert.equal(mail.from, "MAIL FROM:<sender@example.com>");
    assert.deepEqual(mail.recipients, [
      "RCPT TO:<to@example.com>",
      "RCPT TO:<cc@example.com>",
      "RCPT TO:<hidden@example.com>",
    ]);
    assert.match(mail.raw, /Subject: Hello\r\n/);
    assert.doesNotMatch(mail.raw, /hidden@example.com/);
    assert.equal(result.recipients.length, 3);
    assert.match(result.messageId, /^<.*@example\.com>$/);
  });

  it("refuses plaintext login when STARTTLS is unavailable and insecure mode is off", async () => {
    const { port } = await fakeSmtpServer();
    await assert.rejects(
      sendSmtpMail(baseConfig({ port, allowInsecure: false }), {
        to: "to@example.com",
        subject: "Hello",
        body: "Body",
      }),
      /STARTTLS/,
    );
  });

  it("uses AUTH LOGIN when PLAIN is unavailable", async () => {
    const { port, messages } = await fakeSmtpServer({ mechanisms: ["LOGIN"] });
    const result = await sendSmtpMail(baseConfig({ port }), { to: "to@example.com", subject: "Hi", body: "There" });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].auth, "LOGIN sender@example.com app-password");
    assert.equal(result.recipients.length, 1);
  });
});

describe("extension registration and permissions", () => {
  function fakePi() {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    let active = new Set<string>(["read"]);
    return {
      tools,
      commands,
      getActive() { return [...active]; },
      pi: {
        registerTool(def: any) { tools.set(def.name, def); },
        registerCommand(name: string, def: any) { commands.set(name, def); },
        getActiveTools() { return [...active]; },
        setActiveTools(names: string[]) { active = new Set(names); },
      } as any,
    };
  }

  it("registers send_email inactive and only activates it via the /email command", async () => {
    const { pi, tools, commands, getActive } = fakePi();
    registerEmailExtension(pi);
    const tool = tools.get("send_email");
    assert.ok(tool);
    assert.equal(tool.defaultActive, false);
    assert.deepEqual(getActive(), ["read"]);
    const notes: string[] = [];
    const ctx = { ui: { notify: (msg: string) => notes.push(msg) } } as any;
    await commands.get("email").handler("status", ctx);
    assert.match(notes[0], /disabled/);
    await commands.get("email").handler("enable", ctx);
    assert.ok(getActive().includes("send_email"));
    await commands.get("email").handler("disable", ctx);
    assert.ok(!getActive().includes("send_email"));
  });

  it("refuses execution when disabled, without UI, or when the user rejects the preview", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, ".env"), [
      "SMTP_HOST=127.0.0.1",
      "SMTP_PORT=2525",
      "SMTP_SECURE=false",
      "SMTP_ALLOW_INSECURE=1",
      "SMTP_USER=sender@example.com",
      "SMTP_PASS=app-password",
    ].join("\n"));
    const { pi, tools, commands } = fakePi();
    registerEmailExtension(pi);
    const tool = tools.get("send_email");
    const params = { to: "to@example.com", subject: "Hello", body: "Body text" };
    await assert.rejects(tool.execute("id", params, undefined, undefined, { hasUI: true, cwd, ui: { confirm: async () => true } }), /disabled/);
    await commands.get("email").handler("enable", { ui: { notify() {} } });
    await assert.rejects(tool.execute("id", params, undefined, undefined, { hasUI: false, cwd }), /interactive Pi UI/);
    let preview = "";
    await assert.rejects(
      tool.execute("id", params, undefined, undefined, {
        hasUI: true,
        cwd,
        ui: { confirm: async (_title: string, text: string) => { preview = text; return false; } },
      }),
      /cancelled by user/,
    );
    assert.match(preview, /From: sender@example.com/);
    assert.match(preview, /To: to@example.com/);
    assert.match(preview, /Subject: Hello/);
    assert.match(preview, /Body text/);
    assert.doesNotMatch(preview, /app-password/);
  });
});
