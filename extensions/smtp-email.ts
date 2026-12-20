/**
 * SMTP email extension.
 *
 * - Registers send_email inactive by default, so it is invisible to agents until
 *   the user enables it in the current session with /email enable.
 * - Every send requires an interactive confirmation showing the full message.
 * - Reads SMTP credentials from .env in the Pi working directory.
 */
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatEmail, loadSmtpConfig, sendSmtpMail } from "../src/smtp-email.ts";

const TOOL_NAME = "send_email";

const AddressOrAddresses = Type.Union([
  Type.String({ minLength: 3, description: "A recipient email address, or Name <email>." }),
  Type.Array(Type.String({ minLength: 3 }), { minItems: 1, description: "Recipient email addresses." }),
]);

const Parameters = Type.Object({
  to: AddressOrAddresses,
  subject: Type.String({ minLength: 1, maxLength: 500, description: "Email subject line." }),
  body: Type.String({ minLength: 1, maxLength: 200_000, description: "Plain-text email body." }),
  cc: Type.Optional(AddressOrAddresses),
  bcc: Type.Optional(AddressOrAddresses),
  reply_to: Type.Optional(Type.String({ minLength: 3, description: "Optional Reply-To address." })),
});

export default function (pi: ExtensionAPI) {
  let enabled = false;

  pi.registerTool({
    name: TOOL_NAME,
    label: "Send Email (SMTP)",
    description:
      "Send a plain-text email via SMTP using credentials from .env in the Pi working directory. " +
      "Disabled and invisible by default: the user must run /email enable in this session. " +
      "Every send requires explicit interactive confirmation.",
    promptSnippet: "Send a plain-text email via SMTP (only after the user enables /email and confirms the preview)",
    promptGuidelines: [
      "Use send_email only when the user explicitly asks to send an email; it is disabled unless the user has run /email enable and always requires user confirmation.",
    ],
    defaultActive: false,
    exposure: "direct",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
    parameters: Parameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!enabled) {
        throw new Error("send_email is disabled. The user must run /email enable in this session first.");
      }
      if (!ctx.hasUI) {
        throw new Error("send_email requires an interactive Pi UI for explicit user confirmation.");
      }
      const config = loadSmtpConfig(ctx.cwd);
      const input = {
        to: params.to,
        cc: params.cc,
        bcc: params.bcc,
        replyTo: params.reply_to,
        subject: params.subject,
        body: params.body,
      };
      const formatted = formatEmail(config, input);
      const transport = config.secure ? "implicit TLS" : "STARTTLS";
      const preview = `${formatted.preview}\n\nSMTP: ${config.host}:${config.port} (${transport})`;
      const confirmed = await ctx.ui.confirm("Send this email via SMTP?", preview);
      if (!confirmed) {
        throw new Error("Email send cancelled by user.");
      }
      const result = await sendSmtpMail(config, input);
      return {
        content: [{
          type: "text",
          text: `Email sent to ${result.recipients.join(", ")} via ${config.host}:${config.port}. Message-ID: ${result.messageId}`,
        }],
        details: {
          host: config.host,
          port: config.port,
          secure: config.secure,
          from: config.fromAddress,
          to: formatted.envelopeTo,
          subject: params.subject,
          messageId: result.messageId,
          response: result.response,
        },
      };
    },
  });

  pi.registerCommand("email", {
    description: "Enable or disable the SMTP send_email tool for this session: /email enable|disable|status",
    handler: async (args, ctx) => {
      const action = (args ?? "").trim().toLowerCase();
      if (action === "enable" || action === "on") {
        enabled = true;
        const active = pi.getActiveTools();
        if (!active.includes(TOOL_NAME)) pi.setActiveTools([...active, TOOL_NAME]);
        ctx.ui.notify("send_email enabled for this session. Every send will still ask for confirmation.", "info");
        return;
      }
      if (action === "disable" || action === "off") {
        enabled = false;
        pi.setActiveTools(pi.getActiveTools().filter((name) => name !== TOOL_NAME));
        ctx.ui.notify("send_email disabled for this session.", "info");
        return;
      }
      if (!action || action === "status") {
        ctx.ui.notify(`send_email is ${enabled ? "enabled" : "disabled"} for this session. Use /email enable or /email disable.`, "info");
        return;
      }
      ctx.ui.notify("Usage: /email enable | /email disable | /email status", "warning");
    },
  });
}
