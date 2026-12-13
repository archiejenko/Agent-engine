/**
 * Core build Phase 3: the Telegram Bot API port (Bot API 10.5, read 2026-12-13 on core.telegram.org).
 *
 * Only what the approvals channel needs: send a message, remove a message's buttons, answer a button
 * press, register the command list, and (for the setup script, run by Archie) set and read the webhook.
 *
 * - `HttpTelegramApi` is the real adapter: JSON POSTs to https://api.telegram.org/bot<token>/<method>.
 *   Every call has a timeout and retries with backoff; a 429 waits the `retry_after` Telegram gives (up
 *   to a limit), and errors never contain the token (it is part of the URL, so it is scrubbed).
 * - `FakeTelegramApi` records calls in memory; every test and every gate uses it.
 *
 * Telegram is Archie's own channel (decision T2): it is not an "external action" under the kill switch,
 * and it only ever messages the one chat id the caller passes. Nothing here decides who may approve
 * what: that is packages/guardrails/src/telegram-policy.ts and packages/infra/src/telegram/.
 */

/** An inline keyboard button: either a callback code (ours, ≤ 64 bytes) or a link. */
export type TelegramButton =
  | { text: string; callback_data: string }
  | { text: string; url: string };

export interface TelegramSendMessage {
  chat_id: string | number;
  /** HTML parse mode; every dynamic part must already be escaped (see escapeHtml in infra). */
  text: string;
  /** True between 22:00 and 07:00 London for anything that isn't urgent (decision T3). */
  disable_notification?: boolean;
  /** Rows of inline buttons. */
  buttons?: TelegramButton[][];
  /** Ask: show a reply box with this placeholder (1-64 characters). */
  force_reply_placeholder?: string;
  reply_to_message_id?: number;
}

export interface TelegramCommand {
  command: string;
  description: string;
}

export interface TelegramWebhookInfo {
  url: string;
  has_custom_certificate?: boolean;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
  max_connections?: number;
  allowed_updates?: string[];
}

export interface TelegramApi {
  readonly name: string;
  sendMessage(m: TelegramSendMessage): Promise<{ message_id: number }>;
  /** Removes (or replaces) the buttons under a message we sent. */
  editMessageReplyMarkup(
    chatId: string | number,
    messageId: number,
    buttons: TelegramButton[][] | null,
  ): Promise<void>;
  /** Every button press must be answered, or the phone shows a spinner (0-200 characters). */
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
  setMyCommands(commands: TelegramCommand[]): Promise<void>;
  setWebhook(o: {
    url: string;
    secret_token: string;
    allowed_updates: string[];
    drop_pending_updates: boolean;
  }): Promise<void>;
  getWebhookInfo(): Promise<TelegramWebhookInfo>;
  /** Who the bot is (the setup script prints it). */
  getMe(): Promise<{ id: number; username?: string }>;
  /** Pending updates (whoami only, before a webhook is set; Telegram refuses it while one is). */
  getUpdates(): Promise<unknown[]>;
}

export type TelegramErrorReason =
  /** 429: Telegram asked us to slow down. `retry_after` says for how many seconds. */
  | "rate_limited"
  /** 401/403/404: the token is wrong, or the bot was blocked by the user. */
  | "auth"
  /** 400: Telegram refused the request (bad text, message not found, ...). Nothing was sent. */
  | "refused"
  | "timeout"
  | "http";

export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly reason: TelegramErrorReason,
    message: string,
    readonly status: number | null = null,
    readonly retryAfterS: number | null = null,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

/** Telegram's bot tokens look like `123456:ABC-DEF...`; anything token-shaped is removed from text. */
const TOKENISH = /\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g;

/** Removes the token (and anything shaped like a bot token) from an error message or URL. */
export function scrubTelegramToken(text: string, token: string | null): string {
  let out = text;
  if (token) out = out.split(token).join("[key removed]");
  return out.replace(TOKENISH, "[key removed]");
}

const markup = (m: TelegramSendMessage) => {
  if (m.force_reply_placeholder !== undefined)
    return {
      force_reply: true,
      input_field_placeholder: m.force_reply_placeholder.slice(0, 64),
    };
  if (m.buttons && m.buttons.length > 0) return { inline_keyboard: m.buttons };
  return undefined;
};

export interface HttpTelegramOptions {
  token: string;
  timeoutMs: number;
  retries: number;
  /** Longest wait for a 429 we'll sit out inside one call (seconds); longer ones are thrown. */
  maxRetryAfterS?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
}

export class HttpTelegramApi implements TelegramApi {
  readonly name = "telegram";
  private readonly f: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly o: HttpTelegramOptions) {
    this.f = o.fetch ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** One Bot API call, with timeout, retries and backoff. Throws TelegramError (token removed). */
  async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.o.baseUrl ?? "https://api.telegram.org"}/bot${this.o.token}/${method}`;
    let last: TelegramError | null = null;
    for (let attempt = 0; attempt <= this.o.retries; attempt++) {
      if (attempt > 0) await this.sleep(Math.min(8000, 500 * 2 ** (attempt - 1)));
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.o.timeoutMs);
      try {
        const res = await this.f(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: ctl.signal,
        });
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          result?: T;
          description?: string;
          error_code?: number;
          parameters?: { retry_after?: number };
        } | null;
        if (res.ok && json?.ok) return json.result as T;
        const status = json?.error_code ?? res.status;
        const why = scrubTelegramToken(
          `${method}: ${status} ${json?.description ?? res.statusText}`,
          this.o.token,
        );
        if (status === 429) {
          const wait = json?.parameters?.retry_after ?? 1;
          last = new TelegramError(method, "rate_limited", why, status, wait);
          // A short wait is sat out here; a long one goes back to the caller, which stops for this tick.
          if (wait > (this.o.maxRetryAfterS ?? 5) || attempt === this.o.retries) throw last;
          await this.sleep(wait * 1000);
          continue;
        }
        if (status === 401 || status === 403 || status === 404)
          throw new TelegramError(method, "auth", why, status);
        if (status === 400) throw new TelegramError(method, "refused", why, status);
        last = new TelegramError(method, "http", why, status);
      } catch (e) {
        if (e instanceof TelegramError && e.reason !== "http") throw e;
        if (e instanceof TelegramError) last = e;
        else
          last = new TelegramError(
            method,
            (e as Error).name === "AbortError" ? "timeout" : "http",
            scrubTelegramToken(`${method}: ${(e as Error).message}`, this.o.token),
          );
      } finally {
        clearTimeout(timer);
      }
    }
    throw last ?? new TelegramError(method, "http", `${method}: failed`);
  }

  async sendMessage(m: TelegramSendMessage) {
    const reply_markup = markup(m);
    return this.call<{ message_id: number }>("sendMessage", {
      chat_id: m.chat_id,
      text: m.text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(m.disable_notification ? { disable_notification: true } : {}),
      ...(m.reply_to_message_id
        ? {
            reply_parameters: {
              message_id: m.reply_to_message_id,
              allow_sending_without_reply: true,
            },
          }
        : {}),
      ...(reply_markup ? { reply_markup } : {}),
    });
  }

  async editMessageReplyMarkup(
    chatId: string | number,
    messageId: number,
    buttons: TelegramButton[][] | null,
  ) {
    await this.call("editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: buttons ?? [] },
    });
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string) {
    await this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 200) } : {}),
    });
  }

  async setMyCommands(commands: TelegramCommand[]) {
    await this.call("setMyCommands", { commands });
  }

  async setWebhook(o: {
    url: string;
    secret_token: string;
    allowed_updates: string[];
    drop_pending_updates: boolean;
  }) {
    await this.call("setWebhook", o);
  }

  async getWebhookInfo() {
    return this.call<TelegramWebhookInfo>("getWebhookInfo", {});
  }

  async getMe() {
    return this.call<{ id: number; username?: string }>("getMe", {});
  }

  async getUpdates() {
    return this.call<unknown[]>("getUpdates", { allowed_updates: ["message"] });
  }
}

/** In-memory Telegram for tests and gates: records every call, numbers messages from 1000. */
export class FakeTelegramApi implements TelegramApi {
  readonly name = "telegram-fake";
  sent: (TelegramSendMessage & { message_id: number })[] = [];
  edits: { chat_id: string | number; message_id: number; buttons: TelegramButton[][] | null }[] =
    [];
  answers: { id: string; text?: string }[] = [];
  commands: TelegramCommand[] = [];
  webhook: TelegramWebhookInfo = { url: "", pending_update_count: 0 };
  private next = 1000;
  /** Make the next N sendMessage calls fail with this error (rate limits, auth). */
  failNext: TelegramError[] = [];

  async sendMessage(m: TelegramSendMessage) {
    const err = this.failNext.shift();
    if (err) throw err;
    const message_id = this.next++;
    this.sent.push({ ...m, message_id });
    return { message_id };
  }
  async editMessageReplyMarkup(
    chatId: string | number,
    messageId: number,
    buttons: TelegramButton[][] | null,
  ) {
    this.edits.push({ chat_id: chatId, message_id: messageId, buttons });
  }
  async answerCallbackQuery(id: string, text?: string) {
    this.answers.push({ id, ...(text !== undefined ? { text } : {}) });
  }
  async setMyCommands(commands: TelegramCommand[]) {
    this.commands = commands;
  }
  async setWebhook(o: { url: string; allowed_updates: string[] }) {
    this.webhook = { url: o.url, pending_update_count: 0, allowed_updates: o.allowed_updates };
  }
  async getWebhookInfo() {
    return this.webhook;
  }
  async getMe() {
    return { id: 1, username: "fake_bot" };
  }
  async getUpdates() {
    return [];
  }
}
