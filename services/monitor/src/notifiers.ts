import { createHmac } from "node:crypto";
import nodemailer from "nodemailer";
import { displayAccount, shortAccount } from "@litho-vault/sdk";
import { SEVERITY_RANK, type Severity } from "./rules";

export interface Alert {
  id: number;
  rule: string;
  severity: Severity;
  vault: string | null;
  title: string;
  detail: string;
  block: number | null;
  tx: string | null;
  createdAt: number;
}

export interface Notifier {
  name: string;
  minSeverity: Severity;
  send(alert: Alert, links: { vault?: string; tx?: string }): Promise<void>;
}

/** Alert text comes partly from on-chain data: strip control and bidi characters, cap length. */
export function clean(text: string, max = 1_500): string {
  const s = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "");
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function formatAlert(alert: Alert, links: { vault?: string; tx?: string }): { subject: string; text: string } {
  const icon = { info: "ℹ️", warning: "⚠️", high: "🔶", critical: "🚨" }[alert.severity];
  const subject = clean(`${icon} [${alert.severity.toUpperCase()}] ${alert.title}${alert.vault ? ` — vault ${shortAccount(alert.vault, 6)}` : ""}`, 200);
  const lines = [
    subject,
    "",
    clean(alert.detail),
    "",
    alert.vault ? `Vault: ${displayAccount(alert.vault)} (${alert.vault})${links.vault ? ` ${links.vault}` : ""}` : "",
    alert.tx ? `Transaction: ${alert.tx}${links.tx ? ` (${links.tx})` : ""}` : "",
    alert.block !== null ? `Block: ${alert.block}` : "",
    `Rule: ${alert.rule}`,
  ].filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== ""));
  return { subject, text: lines.join("\n") };
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export function slackNotifier(webhookUrl: string, minSeverity: Severity = "warning"): Notifier {
  if (!webhookUrl.startsWith("https://")) throw new Error("Slack webhook URL must be https");
  return {
    name: "slack",
    minSeverity,
    async send(alert, links) {
      const { text } = formatAlert(alert, links);
      // Plain text only: no mrkdwn, so on-chain strings cannot inject links or mentions.
      await post(webhookUrl, { text: text.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!), mrkdwn: false });
    },
  };
}

export function telegramNotifier(botToken: string, chatId: string, minSeverity: Severity = "warning", apiBase = "https://api.telegram.org"): Notifier {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) throw new Error("Invalid Telegram bot token");
  return {
    name: "telegram",
    minSeverity,
    async send(alert, links) {
      const { text } = formatAlert(alert, links);
      // No parse_mode: the text is sent verbatim.
      await post(`${apiBase}/bot${botToken}/sendMessage`, { chat_id: chatId, text, disable_web_page_preview: true });
    },
  };
}

export function webhookNotifier(url: string, secret: string, minSeverity: Severity = "info"): Notifier {
  if (!url.startsWith("https://") && !url.startsWith("http://127.0.0.1") && !url.startsWith("http://localhost")) throw new Error("Webhook URL must be https");
  return {
    name: "webhook",
    minSeverity,
    async send(alert, links) {
      const body = JSON.stringify({ ...alert, links });
      const signature = createHmac("sha256", secret).update(body).digest("hex");
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-litho-vault-signature": `sha256=${signature}` }, body, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
  };
}

export function emailNotifier(smtpUrl: string, from: string, to: string[], minSeverity: Severity = "high"): Notifier {
  // Bounded like the HTTP channels (nodemailer waits up to 2 min to connect and 10 min on a stalled
  // socket), so one slow server cannot hold a pass past the monitor's leader lock. The URL's query
  // string can still override them.
  const transport =
    smtpUrl === "json"
      ? nodemailer.createTransport({ jsonTransport: true })
      : nodemailer.createTransport({ url: smtpUrl, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 });
  return {
    name: "email",
    minSeverity,
    async send(alert, links) {
      const { subject, text } = formatAlert(alert, links);
      await transport.sendMail({ from, to, subject, text });
    },
  };
}

export function shouldSend(notifier: Notifier, severity: Severity) {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[notifier.minSeverity];
}
