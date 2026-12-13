import { parseArgs } from "node:util";
import { COMMANDS } from "@ae/infra";
import { HttpTelegramApi, TelegramError } from "@ae/ports";
import { loadDevVars } from "./lib.ts";

/**
 * Core build Phase 3: Telegram setup, run by Archie on the laptop (cloud sessions never hold the token).
 * Step-by-step instructions: docs/runbooks/telegram.md.
 *
 *   pnpm telegram:secret                       prints a new random webhook secret (save it, don't share it)
 *   pnpm telegram:whoami                        after you've messaged the bot: prints your chat id and user id
 *   pnpm telegram:setup --url https://<host>    points Telegram at <host>/webhooks/telegram, registers the
 *                                               commands, and prints what Telegram now has
 *
 * Reads TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from the environment or from .dev.vars (git-ignored).
 * Never prints either of them.
 */

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { url: { type: "string" } },
});
const cmd = positionals[0];
const vars = { ...loadDevVars(), ...process.env } as Record<string, string | undefined>;

function need(name: string): string {
  const v = vars[name]?.trim();
  if (!v) {
    console.error(`✗ ${name} isn't set. Put it in .dev.vars (git-ignored) or export it first.`);
    process.exit(1);
  }
  return v;
}

const bot = () =>
  new HttpTelegramApi({ token: need("TELEGRAM_BOT_TOKEN"), timeoutMs: 10_000, retries: 2 });

async function main() {
  switch (cmd) {
    case "secret": {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      const s = Buffer.from(bytes).toString("base64url");
      console.log(
        "A new webhook secret (43 characters of A-Z a-z 0-9 _ -). Save it as TELEGRAM_WEBHOOK_SECRET in .dev.vars",
      );
      console.log(
        "and in Cloudflare (Controls → Keys, or `wrangler secret put TELEGRAM_WEBHOOK_SECRET`):\n",
      );
      console.log(s);
      return;
    }
    case "whoami": {
      const api = bot();
      const me = await api.getMe();
      console.log(`Bot: @${me.username ?? "?"} (id ${me.id})`);
      let updates: unknown[];
      try {
        updates = await api.getUpdates();
      } catch (e) {
        if (e instanceof TelegramError && e.status === 409) {
          console.error(
            "✗ A webhook is already set, so Telegram won't hand updates to this script. whoami only works before `pnpm telegram:setup`.",
          );
          process.exit(1);
        }
        throw e;
      }
      const seen = new Map<string, { chat: number; type: string; user: number }>();
      for (const u of updates as {
        message?: { chat: { id: number; type: string }; from?: { id: number } };
      }[]) {
        const m = u.message;
        if (!m?.from) continue;
        seen.set(`${m.chat.id}:${m.from.id}`, {
          chat: m.chat.id,
          type: m.chat.type,
          user: m.from.id,
        });
      }
      if (seen.size === 0) {
        console.log(
          "No messages yet. Open the bot in Telegram, press Start (or send 'hi'), then run this again.",
        );
        return;
      }
      for (const s of seen.values())
        console.log(
          `chat id ${s.chat} (${s.type}) · user id ${s.user}${s.type === "private" ? "  ← use these two" : "  (not a private chat: don't use)"}`,
        );
      return;
    }
    case "setup": {
      const base = (values.url ?? vars.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
      if (!/^https:\/\/[a-z0-9.-]+$/i.test(base)) {
        console.error(
          "✗ Give the PUBLIC host, e.g. --url https://sites.ejtech.co.uk (https, no path). It must be the Access Bypass host: Telegram can't log in.",
        );
        process.exit(1);
      }
      const secret = need("TELEGRAM_WEBHOOK_SECRET");
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
        console.error(
          "✗ TELEGRAM_WEBHOOK_SECRET must be 1-256 characters of A-Z a-z 0-9 _ - (try `pnpm telegram:secret`).",
        );
        process.exit(1);
      }
      const api = bot();
      const url = `${base}/webhooks/telegram`;
      await api.setWebhook({
        url,
        secret_token: secret,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      await api.setMyCommands(
        COMMANDS.map((c) => ({ command: c.command, description: c.description })),
      );
      const info = await api.getWebhookInfo();
      console.log(`✓ Webhook: ${info.url}`);
      console.log(`  Updates waiting: ${info.pending_update_count}`);
      console.log(
        `  Allowed updates: ${(info.allowed_updates ?? []).join(", ") || "(Telegram's default)"}`,
      );
      if (info.last_error_message)
        console.log(
          `  Last error from Telegram: ${info.last_error_message} (normal before the Worker has the secret)`,
        );
      console.log(`✓ Commands: ${COMMANDS.map((c) => `/${c.command}`).join(" ")}`);
      console.log("Next: turn Telegram on in Controls, then send /status to the bot.");
      return;
    }
    default:
      console.error(
        "Usage: pnpm telegram:secret | pnpm telegram:whoami | pnpm telegram:setup --url https://<public host>",
      );
      process.exit(1);
  }
}

main().catch((e) => {
  // TelegramError messages never contain the token (scrubbed in the port).
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
