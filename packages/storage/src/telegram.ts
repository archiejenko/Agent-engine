import type { SqlDriver } from "./driver.ts";

/**
 * Core build Phase 3 (core database, migration 0050): what the Telegram channel needs to remember.
 *
 * This file only stores and reads. The RULES (who may press what, what Telegram may decide, what gets
 * sent when) live in packages/infra/src/telegram/. Nothing stored here is a secret: the bot token and
 * the webhook secret never reach the database (rule 20).
 */

export interface TelegramCodeRow {
  code: string;
  decision_id: string;
  option: string;
  chat_message_id: number | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

export interface TelegramMessageRow {
  kind: string;
  ref: string;
  chat_message_id: number | null;
  sent_at: string;
  status: "sent" | "failed" | "closed";
  error: string | null;
}

export type TelegramAskStatus = "prompted" | "asked" | "answered" | "refused" | "failed";

export interface TelegramAskRow {
  prompt_message_id: number;
  decision_id: string | null;
  ticket_id: string | null;
  asked_at: string;
  question: string | null;
  questioned_at: string | null;
  status: TelegramAskStatus;
  answer: string | null;
  answered_at: string | null;
}

const num = (v: unknown) => (v == null ? null : Number(v));

const toCode = (r: Record<string, unknown>): TelegramCodeRow => ({
  code: r.code as string,
  decision_id: r.decision_id as string,
  option: r.option as string,
  chat_message_id: num(r.chat_message_id),
  created_at: r.created_at as string,
  expires_at: r.expires_at as string,
  used_at: (r.used_at as string | null) ?? null,
});

const toMessage = (r: Record<string, unknown>): TelegramMessageRow => ({
  kind: r.kind as string,
  ref: r.ref as string,
  chat_message_id: num(r.chat_message_id),
  sent_at: r.sent_at as string,
  status: r.status as TelegramMessageRow["status"],
  error: (r.error as string | null) ?? null,
});

const toAsk = (r: Record<string, unknown>): TelegramAskRow => ({
  prompt_message_id: Number(r.prompt_message_id),
  decision_id: (r.decision_id as string | null) ?? null,
  ticket_id: (r.ticket_id as string | null) ?? null,
  asked_at: r.asked_at as string,
  question: (r.question as string | null) ?? null,
  questioned_at: (r.questioned_at as string | null) ?? null,
  status: r.status as TelegramAskStatus,
  answer: (r.answer as string | null) ?? null,
  answered_at: (r.answered_at as string | null) ?? null,
});

/** Departments step 3: a "No, here's why" prompt waiting for (or used by) Archie's reply. */
export interface TelegramReasonRow {
  prompt_message_id: number;
  decision_id: string;
  code: string;
  prompted_at: string;
  status: "prompted" | "used";
  reason: string | null;
  used_at: string | null;
  lesson_path: string | null;
}

const toReason = (r: Record<string, unknown>): TelegramReasonRow => ({
  prompt_message_id: Number(r.prompt_message_id),
  decision_id: r.decision_id as string,
  code: r.code as string,
  prompted_at: r.prompted_at as string,
  status: r.status as TelegramReasonRow["status"],
  reason: (r.reason as string | null) ?? null,
  used_at: (r.used_at as string | null) ?? null,
  lesson_path: (r.lesson_path as string | null) ?? null,
});

export function telegramStorage(db: SqlDriver) {
  return {
    telegram: {
      updates: {
        /**
         * Records an update id before anything else happens. True the first time; false for a repeat
         * (Telegram retries until it gets a 2xx, so the same update can arrive more than once).
         */
        record: async (updateId: number, kind: string, at: string): Promise<boolean> =>
          (
            await db.run(
              "INSERT OR IGNORE INTO telegram_updates (update_id, received_at, kind) VALUES (?, ?, ?)",
              [updateId, at, kind],
            )
          ).changes === 1,
        /** What we did with it (for the audit trail): e.g. "decided", "refused:policy", "ignored:user". */
        setOutcome: async (updateId: number, outcome: string) => {
          await db.run("UPDATE telegram_updates SET outcome = ? WHERE update_id = ?", [
            outcome.slice(0, 200),
            updateId,
          ]);
        },
        get: async (updateId: number) =>
          (
            await db.all<{ update_id: number; kind: string; outcome: string }>(
              "SELECT update_id, kind, outcome FROM telegram_updates WHERE update_id = ?",
              [updateId],
            )
          )[0] ?? null,
      },
      codes: {
        add: async (rows: Omit<TelegramCodeRow, "used_at" | "chat_message_id">[]) => {
          if (rows.length === 0) return;
          await db.batch(
            rows.map((r) => ({
              sql: "INSERT INTO telegram_codes (code, decision_id, option, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
              params: [r.code, r.decision_id, r.option, r.created_at, r.expires_at],
            })),
          );
        },
        /** Links the codes to the message that carries their buttons (so the buttons can be removed). */
        attachMessage: async (codes: string[], chatMessageId: number) => {
          if (codes.length === 0) return;
          await db.run(
            `UPDATE telegram_codes SET chat_message_id = ? WHERE code IN (${codes.map(() => "?").join(",")})`,
            [chatMessageId, ...codes],
          );
        },
        get: async (code: string): Promise<TelegramCodeRow | null> => {
          const [r] = await db.all("SELECT * FROM telegram_codes WHERE code = ?", [code]);
          return r ? toCode(r) : null;
        },
        /**
         * Spends a code. Only one caller can ever get true for a code (compare-and-set on used_at), so
         * a double tap, a retried update or two phones racing can't decide twice.
         */
        spend: async (code: string, at: string): Promise<boolean> =>
          (
            await db.run(
              "UPDATE telegram_codes SET used_at = ? WHERE code = ? AND used_at IS NULL AND expires_at > ?",
              [at, code, at],
            )
          ).changes === 1,
        /** Spends every other code of a decision (its other buttons) once it's decided. */
        spendAllFor: async (decisionId: string, at: string) => {
          await db.run(
            "UPDATE telegram_codes SET used_at = ? WHERE decision_id = ? AND used_at IS NULL",
            [at, decisionId],
          );
        },
        forDecision: async (decisionId: string): Promise<TelegramCodeRow[]> =>
          (
            await db.all("SELECT * FROM telegram_codes WHERE decision_id = ? ORDER BY created_at", [
              decisionId,
            ])
          ).map(toCode),
      },
      messages: {
        get: async (kind: string, ref: string): Promise<TelegramMessageRow | null> => {
          const [r] = await db.all("SELECT * FROM telegram_messages WHERE kind = ? AND ref = ?", [
            kind,
            ref,
          ]);
          return r ? toMessage(r) : null;
        },
        /** Records a message once per (kind, ref). False if one was already recorded. */
        put: async (m: TelegramMessageRow): Promise<boolean> =>
          (
            await db.run(
              "INSERT OR IGNORE INTO telegram_messages (kind, ref, chat_message_id, sent_at, status, error) VALUES (?, ?, ?, ?, ?, ?)",
              [m.kind, m.ref, m.chat_message_id, m.sent_at, m.status, m.error],
            )
          ).changes === 1,
        /** A failed send is retried on a later tick: this replaces the failed row only. */
        retry: async (m: TelegramMessageRow): Promise<boolean> =>
          (
            await db.run(
              "UPDATE telegram_messages SET chat_message_id = ?, sent_at = ?, status = ?, error = ? WHERE kind = ? AND ref = ? AND status = 'failed'",
              [m.chat_message_id, m.sent_at, m.status, m.error, m.kind, m.ref],
            )
          ).changes === 1,
        setStatus: async (kind: string, ref: string, status: TelegramMessageRow["status"]) => {
          await db.run("UPDATE telegram_messages SET status = ? WHERE kind = ? AND ref = ?", [
            status,
            kind,
            ref,
          ]);
        },
        list: async (o: { kind?: string; status?: TelegramMessageRow["status"] } = {}) =>
          (
            await db.all(
              `SELECT * FROM telegram_messages WHERE 1 = 1${o.kind ? " AND kind = ?" : ""}${o.status ? " AND status = ?" : ""} ORDER BY sent_at`,
              [...(o.kind ? [o.kind] : []), ...(o.status ? [o.status] : [])],
            )
          ).map(toMessage),
      },
      asks: {
        add: async (a: {
          prompt_message_id: number;
          decision_id: string | null;
          ticket_id: string | null;
          asked_at: string;
        }) => {
          await db.run(
            "INSERT OR IGNORE INTO telegram_asks (prompt_message_id, decision_id, ticket_id, asked_at) VALUES (?, ?, ?, ?)",
            [a.prompt_message_id, a.decision_id, a.ticket_id, a.asked_at],
          );
        },
        get: async (promptMessageId: number): Promise<TelegramAskRow | null> => {
          const [r] = await db.all("SELECT * FROM telegram_asks WHERE prompt_message_id = ?", [
            promptMessageId,
          ]);
          return r ? toAsk(r) : null;
        },
        /** Stores the question; only once per prompt (a second reply to the same prompt is ignored). */
        setQuestion: async (promptMessageId: number, question: string, at: string) =>
          (
            await db.run(
              "UPDATE telegram_asks SET question = ?, questioned_at = ?, status = 'asked' WHERE prompt_message_id = ? AND status = 'prompted'",
              [question, at, promptMessageId],
            )
          ).changes === 1,
        /** Closes an asked question (answered, refused for budget, or failed). Only once. */
        finish: async (
          promptMessageId: number,
          status: Exclude<TelegramAskStatus, "prompted" | "asked">,
          answer: string | null,
          at: string,
        ) =>
          (
            await db.run(
              "UPDATE telegram_asks SET status = ?, answer = ?, answered_at = ? WHERE prompt_message_id = ? AND status = 'asked'",
              [status, answer, at, promptMessageId],
            )
          ).changes === 1,
        /** Questions waiting for an answer, oldest first. */
        waiting: async (limit = 5): Promise<TelegramAskRow[]> =>
          (
            await db.all(
              "SELECT * FROM telegram_asks WHERE status = 'asked' ORDER BY questioned_at LIMIT ?",
              [limit],
            )
          ).map(toAsk),
      },
      /** Departments step 3: reject-with-reason prompts (migration 0056). */
      reasons: {
        add: async (r: {
          prompt_message_id: number;
          decision_id: string;
          code: string;
          prompted_at: string;
        }) => {
          await db.run(
            "INSERT OR IGNORE INTO telegram_reasons (prompt_message_id, decision_id, code, prompted_at) VALUES (?, ?, ?, ?)",
            [r.prompt_message_id, r.decision_id, r.code, r.prompted_at],
          );
        },
        get: async (promptMessageId: number): Promise<TelegramReasonRow | null> => {
          const [r] = await db.all("SELECT * FROM telegram_reasons WHERE prompt_message_id = ?", [
            promptMessageId,
          ]);
          return r ? toReason(r) : null;
        },
        /** Takes the reply, once (compare-and-set): true for the first reply, false after. */
        use: async (promptMessageId: number, reason: string, at: string): Promise<boolean> =>
          (
            await db.run(
              "UPDATE telegram_reasons SET status = 'used', reason = ?, used_at = ? WHERE prompt_message_id = ? AND status = 'prompted'",
              [reason, at, promptMessageId],
            )
          ).changes === 1,
        /** Reasons given whose lesson isn't saved yet (the departments job writes them). */
        withoutLesson: async (limit = 10): Promise<TelegramReasonRow[]> =>
          (
            await db.all(
              "SELECT * FROM telegram_reasons WHERE status = 'used' AND lesson_path IS NULL ORDER BY used_at LIMIT ?",
              [limit],
            )
          ).map(toReason),
        setLesson: async (promptMessageId: number, path: string) => {
          await db.run("UPDATE telegram_reasons SET lesson_path = ? WHERE prompt_message_id = ?", [
            path,
            promptMessageId,
          ]);
        },
      },
      /**
       * Follow-up 3: the rolling 24-hour total approved from Telegram (migration 0051). Saying no is
       * never recorded: it spends and sends nothing.
       */
      approvals: {
        /** The total approved from Telegram at or after `since`. */
        totalSince: async (since: string): Promise<number> => {
          const [r] = await db.all(
            "SELECT COALESCE(SUM(amount_gbp), 0) AS t FROM telegram_approvals WHERE approved_at >= ?",
            [since],
          );
          return Number((r as { t?: number } | undefined)?.t ?? 0);
        },
        /**
         * Records an approval only if the total since `since` plus this amount stays within `max`, in
         * one statement (compare-and-set), so two approvals racing can't both fit under the cap. True
         * when recorded; false when it would go over (or this decision is already recorded).
         */
        reserve: async (o: {
          decision_id: string;
          option: string;
          class: "spend" | "send";
          amount_gbp: number;
          at: string;
          since: string;
          max_gbp: number;
        }): Promise<boolean> =>
          (
            await db.run(
              `INSERT OR IGNORE INTO telegram_approvals (decision_id, option, class, amount_gbp, approved_at)
               SELECT ?, ?, ?, ?, ?
               WHERE (SELECT COALESCE(SUM(amount_gbp), 0) FROM telegram_approvals WHERE approved_at >= ?) + ? <= ?`,
              [
                o.decision_id,
                o.option,
                o.class,
                o.amount_gbp,
                o.at,
                o.since,
                o.amount_gbp,
                o.max_gbp,
              ],
            )
          ).changes === 1,
        /** Undoes a reservation whose decision then didn't go through (someone decided it first). */
        release: async (decisionId: string): Promise<void> => {
          await db.run("DELETE FROM telegram_approvals WHERE decision_id = ?", [decisionId]);
        },
      },
    },
  };
}

export type TelegramStorage = ReturnType<typeof telegramStorage>;
