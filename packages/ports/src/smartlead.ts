/**
 * Smartlead port (v4 Phase 3, integrations I3). REST, from api.smartlead.ai (llms.txt, openapi/core.json,
 * the webhook and rate-limit guides; read first-hand 2026-12-01). Only the endpoints the engine needs:
 * - campaign set-up (create, settings with tracking OFF, one-step sequence, attach the inbox's account);
 * - add a lead (first touch), reply in thread (follow-up), delete or pause a queued lead (late
 *   suppression), pause a campaign, the global block list;
 * - read back a campaign's settings and sequence (tracking and step count are checked before use);
 * - list email accounts: ONLY id, address and daily limits are kept (the API also returns SMTP/IMAP
 *   passwords, which never leave this file).
 * The key goes in the X-API-Key header, never a URL. 429s back off using the rate-limit headers.
 */
export interface SmartleadAccount {
  id: string;
  from_email: string;
  message_per_day: number;
  daily_sent_count: number;
}
export interface SmartleadCampaignState {
  id: string;
  status: string;
  track_settings: string[];
  steps: number;
  /**
   * Archie's decision 2 (2026-12-13): what the launch card shows and the launch checks compare. Read back
   * from GET /campaigns/{id} and GET /campaigns/{id}/sequences (openapi/core.json, read 2026-12-13).
   */
  sequence?: { subject: string; body: string }[];
  send_as_plain_text?: boolean;
  unsubscribe_text?: string;
  stop_lead_settings?: string;
}
/** An inbox attached to a campaign: only id, address and daily limit are kept (never passwords). */
export interface SmartleadCampaignAccount {
  id: string;
  from_email: string;
  message_per_day: number;
}
/**
 * Body of POST /campaigns/{id}/reply-email-thread. Smartlead's webhook docs (events reference, read
 * 2026-12-22): to answer in a thread, `email_stats_id` = the `stats_id` Smartlead gave the message (on the
 * EMAIL_REPLY event, or on a message-history row), never the email's `message_id`.
 */
export interface SmartleadThreadReply {
  email_stats_id: string;
  email_body: string;
  /** The lead's reply being answered (EMAIL_REPLY `reply_message.message_id`), when there is one. */
  reply_message_id?: string;
}
/** One row of a lead's message history; only the fields the engine reads are kept. */
export interface SmartleadHistoryItem {
  stats_id: string;
  type: string;
  message_id: string | null;
  time: string | null;
}
export interface SmartleadApi {
  readonly name: string;
  createCampaign(name: string): Promise<string>;
  updateSettings(campaignId: string, settings: Record<string, unknown>): Promise<void>;
  saveOneStepSequence(campaignId: string, subject: string, body: string): Promise<void>;
  addEmailAccount(campaignId: string, accountId: string): Promise<void>;
  setCampaignStatus(campaignId: string, status: "START" | "PAUSED"): Promise<void>;
  campaignState(campaignId: string): Promise<SmartleadCampaignState>;
  /** The inboxes attached to a campaign (GET /campaigns/{id}/email-accounts). */
  campaignAccounts(campaignId: string): Promise<SmartleadCampaignAccount[]>;
  addLead(
    campaignId: string,
    lead: { email: string; custom_fields: Record<string, string> },
  ): Promise<{ lead_id: string | null; blocked: boolean }>;
  deleteLead(campaignId: string, leadId: string): Promise<void>;
  pauseLead(campaignId: string, leadId: string): Promise<void>;
  replyInThread(campaignId: string, r: SmartleadThreadReply): Promise<void>;
  /**
   * A lead's messages in a campaign (GET /campaigns/{id}/leads/{lead_id}/message-history). Each SENT or
   * REPLY row carries the `stats_id` that reply-email-thread needs as `email_stats_id`.
   */
  leadMessageHistory(campaignId: string, leadId: string): Promise<SmartleadHistoryItem[]>;
  blockList(entries: string[]): Promise<void>;
  accounts(): Promise<SmartleadAccount[]>;
}

/** Review M3: every email address in a provider's text, replaced (an error body can quote a lead). */
export const redactEmails = (text: string) =>
  text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");

export class SmartleadHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SmartleadHttpError";
  }
}

/** REAL adapter. Built against the OpenAPI file; NOT run live in the build session (no key). */
export class HttpSmartleadApi implements SmartleadApi {
  readonly name = "smartlead";
  constructor(
    private readonly o: {
      apiKey: string;
      baseUrl: string;
      timeoutMs: number;
      fetch?: typeof fetch;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  private async req<T>(method: string, path: string, body?: unknown, tries = 3): Promise<T> {
    const f = this.o.fetch ?? fetch;
    for (let attempt = 1; ; attempt++) {
      const res = await f(`${this.o.baseUrl}${path}`, {
        method,
        headers: { "X-API-Key": this.o.apiKey, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.o.timeoutMs),
      });
      if (res.status === 429 && attempt < tries) {
        const reset = Number(
          res.headers.get("retry-after") ?? res.headers.get("x-ratelimit-reset") ?? "5",
        );
        await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(
          Math.min(60, Math.max(1, reset)) * 1000,
        );
        continue;
      }
      const text = await res.text();
      // Never echo the request (it carries the key in a header only) and keep error text short. Review
      // M3: Smartlead's error bodies can quote a lead's address, so addresses are redacted before the
      // text goes into an error that may be logged.
      if (!res.ok)
        throw new SmartleadHttpError(
          res.status,
          `smartlead ${method} ${redactEmails(path.split("?")[0] ?? "")}: ${res.status} ${redactEmails(text).slice(0, 200)}`,
        );
      return (text ? JSON.parse(text) : {}) as T;
    }
  }

  async createCampaign(name: string) {
    const r = await this.req<{ id: number }>("POST", "/campaigns/create", { name });
    return String(r.id);
  }
  async updateSettings(id: string, settings: Record<string, unknown>) {
    await this.req("POST", `/campaigns/${id}/settings`, settings);
  }
  async saveOneStepSequence(id: string, subject: string, body: string) {
    await this.req("POST", `/campaigns/${id}/sequences`, {
      sequences: [
        { seq_number: 1, seq_delay_details: { delay_in_days: 0 }, subject, email_body: body },
      ],
    });
  }
  async addEmailAccount(id: string, accountId: string) {
    await this.req("POST", `/campaigns/${id}/email-accounts`, {
      email_account_ids: [Number(accountId)],
    });
  }
  async setCampaignStatus(id: string, status: "START" | "PAUSED") {
    await this.req("POST", `/campaigns/${id}/status`, { status });
  }
  async campaignState(id: string): Promise<SmartleadCampaignState> {
    const c = await this.req<{
      id: number;
      status: string;
      track_settings?: string[];
      send_as_plain_text?: boolean;
      unsubscribe_text?: string;
      stop_lead_settings?: string;
    }>("GET", `/campaigns/${id}`);
    const seq = await this.req<{ subject?: string; email_body?: string }[]>(
      "GET",
      `/campaigns/${id}/sequences`,
    );
    const steps = Array.isArray(seq) ? seq : [];
    return {
      id: String(c.id),
      status: c.status,
      track_settings: c.track_settings ?? [],
      steps: steps.length,
      sequence: steps.map((x) => ({ subject: x.subject ?? "", body: x.email_body ?? "" })),
      ...(c.send_as_plain_text === undefined ? {} : { send_as_plain_text: c.send_as_plain_text }),
      ...(c.unsubscribe_text === undefined ? {} : { unsubscribe_text: c.unsubscribe_text }),
      ...(c.stop_lead_settings === undefined ? {} : { stop_lead_settings: c.stop_lead_settings }),
    };
  }
  async campaignAccounts(id: string): Promise<SmartleadCampaignAccount[]> {
    const rows = await this.req<Record<string, unknown>[]>(
      "GET",
      `/campaigns/${id}/email-accounts`,
    );
    // Keep only what the checks need; passwords and hosts are dropped here.
    return (Array.isArray(rows) ? rows : []).map((a) => ({
      id: String(a.id),
      from_email: String(a.from_email ?? ""),
      message_per_day: Number(a.message_per_day ?? 0),
    }));
  }
  async addLead(id: string, lead: { email: string; custom_fields: Record<string, string> }) {
    const r = await this.req<{
      block_count?: number;
      unsubscribed_leads?: number;
      emailToLeadIdMap?: {
        newlyAddedLeads?: Record<string, number>;
        existingLeads?: Record<string, number>;
      };
    }>("POST", `/campaigns/${id}/leads`, {
      lead_list: [{ email: lead.email, custom_fields: lead.custom_fields }],
      // Never skip Smartlead's own lists: a second lock behind ours.
      settings: {
        ignore_global_block_list: false,
        ignore_unsubscribe_list: false,
        ignore_community_bounce_list: false,
        return_lead_ids: true,
      },
    });
    const map = {
      ...(r.emailToLeadIdMap?.newlyAddedLeads ?? {}),
      ...(r.emailToLeadIdMap?.existingLeads ?? {}),
    };
    const leadId = map[lead.email] ?? map[lead.email.toLowerCase()];
    return {
      lead_id: leadId === undefined ? null : String(leadId),
      blocked: (r.block_count ?? 0) + (r.unsubscribed_leads ?? 0) > 0,
    };
  }
  async deleteLead(id: string, leadId: string) {
    await this.req("DELETE", `/campaigns/${id}/leads/${leadId}`);
  }
  async pauseLead(id: string, leadId: string) {
    await this.req("POST", `/campaigns/${id}/leads/${leadId}/pause`, {});
  }
  async replyInThread(id: string, r: SmartleadThreadReply) {
    await this.req("POST", `/campaigns/${id}/reply-email-thread`, r);
  }
  async leadMessageHistory(id: string, leadId: string): Promise<SmartleadHistoryItem[]> {
    const r = await this.req<{ history?: Record<string, unknown>[] }>(
      "GET",
      `/campaigns/${id}/leads/${leadId}/message-history`,
    );
    return (Array.isArray(r?.history) ? r.history : [])
      .filter((h) => typeof h.stats_id === "string" && h.stats_id !== "")
      .map((h) => ({
        stats_id: String(h.stats_id),
        type: String(h.type ?? ""),
        message_id: h.message_id == null ? null : String(h.message_id),
        time: h.time == null ? null : String(h.time),
      }));
  }
  async blockList(entries: string[]) {
    await this.req("POST", "/leads/add-domain-block-list", { domain_block_list: entries });
  }
  async accounts(): Promise<SmartleadAccount[]> {
    const rows = await this.req<Record<string, unknown>[]>("GET", "/email-accounts");
    // Keep only what the engine needs; passwords and hosts are dropped here.
    return (Array.isArray(rows) ? rows : []).map((a) => ({
      id: String(a.id),
      from_email: String(a.from_email ?? ""),
      message_per_day: Number(a.message_per_day ?? 0),
      daily_sent_count: Number(a.daily_sent_count ?? 0),
    }));
  }
}

/**
 * In-memory Smartlead for tests and the sandbox. Leads stay QUEUED until `flush()` (Smartlead's own send
 * schedule); a deleted or paused lead never sends. Can be told to fail deletes/pauses, or to ignore the
 * tracking settings it's given (to prove the read-back check).
 */
export class FakeSmartleadApi implements SmartleadApi {
  readonly name = "fake-smartlead";
  calls: { op: string; args: unknown }[] = [];
  campaigns = new Map<
    string,
    {
      status: string;
      track: string[];
      steps: number;
      accounts: string[];
      sequence: { subject: string; body: string }[];
      settings: Record<string, unknown>;
    }
  >();
  /** Every status the fake ever reported for each campaign, in order (tests prove it never went ACTIVE early). */
  statusHistory: { id: string; status: string }[] = [];
  leads = new Map<
    string,
    {
      campaign: string;
      email: string;
      fields: Record<string, string>;
      state: "queued" | "sent" | "deleted" | "paused";
    }
  >();
  replies: ({ campaign: string } & SmartleadThreadReply)[] = [];
  /** Message history per lead id, as GET message-history would return it (tests seed it). */
  history = new Map<string, SmartleadHistoryItem[]>();
  blocked: string[] = [];
  failDeletes = false;
  failPauses = false;
  ignoreTrackingSettings = false;
  constructor(public accountsList: SmartleadAccount[] = []) {}
  private log(op: string, args: unknown) {
    this.calls.push({ op, args });
  }
  async createCampaign(name: string) {
    this.log("createCampaign", { name });
    const id = String(1000 + this.campaigns.size);
    this.campaigns.set(id, {
      status: "DRAFTED",
      track: [],
      steps: 0,
      accounts: [],
      sequence: [],
      settings: {},
    });
    this.statusHistory.push({ id, status: "DRAFTED" });
    return id;
  }
  async updateSettings(id: string, s: Record<string, unknown>) {
    this.log("updateSettings", { id, s });
    const c = this.campaigns.get(id);
    if (c && !this.ignoreTrackingSettings) c.track = [...((s.track_settings as string[]) ?? [])];
    if (c) c.settings = { ...c.settings, ...s };
  }
  async saveOneStepSequence(id: string, subject: string, body: string) {
    this.log("saveOneStepSequence", { id, subject, body });
    const c = this.campaigns.get(id);
    if (c) {
      c.steps = 1;
      c.sequence = [{ subject, body }];
    }
  }
  async addEmailAccount(id: string, accountId: string) {
    this.log("addEmailAccount", { id, accountId });
    this.campaigns.get(id)?.accounts.push(accountId);
  }
  async setCampaignStatus(id: string, status: "START" | "PAUSED") {
    this.log("setCampaignStatus", { id, status });
    const c = this.campaigns.get(id);
    if (c) {
      c.status = status === "START" ? "ACTIVE" : "PAUSED";
      this.statusHistory.push({ id, status: c.status });
    }
  }
  async campaignState(id: string) {
    const c = this.campaigns.get(id);
    if (!c) throw new SmartleadHttpError(404, "no campaign");
    return {
      id,
      status: c.status,
      track_settings: [...c.track],
      steps: c.steps,
      sequence: c.sequence.map((x) => ({ ...x })),
      send_as_plain_text: c.settings.send_as_plain_text as boolean | undefined,
      unsubscribe_text: c.settings.unsubscribe_text as string | undefined,
      stop_lead_settings: c.settings.stop_lead_settings as string | undefined,
    };
  }
  async campaignAccounts(id: string) {
    const c = this.campaigns.get(id);
    if (!c) throw new SmartleadHttpError(404, "no campaign");
    return c.accounts.map((a) => {
      const acc = this.accountsList.find((x) => x.id === a);
      return {
        id: a,
        from_email: acc?.from_email ?? "",
        message_per_day: acc?.message_per_day ?? 0,
      };
    });
  }
  async addLead(id: string, lead: { email: string; custom_fields: Record<string, string> }) {
    this.log("addLead", { id, email: lead.email });
    if (this.blocked.includes(lead.email) || this.blocked.includes(lead.email.split("@")[1] ?? ""))
      return { lead_id: null, blocked: true };
    const leadId = String(5000 + this.leads.size);
    this.leads.set(leadId, {
      campaign: id,
      email: lead.email,
      fields: lead.custom_fields,
      state: "queued",
    });
    return { lead_id: leadId, blocked: false };
  }
  async deleteLead(id: string, leadId: string) {
    this.log("deleteLead", { id, leadId });
    if (this.failDeletes) throw new SmartleadHttpError(500, "delete failed");
    const l = this.leads.get(leadId);
    if (l && l.state === "queued") l.state = "deleted";
  }
  async pauseLead(id: string, leadId: string) {
    this.log("pauseLead", { id, leadId });
    if (this.failPauses) throw new SmartleadHttpError(500, "pause failed");
    const l = this.leads.get(leadId);
    if (l && l.state === "queued") l.state = "paused";
  }
  async replyInThread(id: string, r: SmartleadThreadReply) {
    this.log("replyInThread", { id, email_stats_id: r.email_stats_id });
    this.replies.push({ campaign: id, ...r });
  }
  async leadMessageHistory(id: string, leadId: string) {
    this.log("leadMessageHistory", { id, leadId });
    return (this.history.get(leadId) ?? []).map((h) => ({ ...h }));
  }
  async blockList(entries: string[]) {
    this.log("blockList", { entries });
    this.blocked.push(...entries);
  }
  async accounts() {
    return this.accountsList.map((a) => ({ ...a }));
  }
  /** Smartlead's scheduler runs: every queued lead in an ACTIVE campaign sends. Returns what sent. */
  flush(): { lead_id: string; email: string }[] {
    const out: { lead_id: string; email: string }[] = [];
    for (const [id, l] of this.leads) {
      const c = this.campaigns.get(l.campaign);
      if (l.state === "queued" && c?.status === "ACTIVE") {
        l.state = "sent";
        out.push({ lead_id: id, email: l.email });
      }
    }
    return out;
  }
}

/**
 * Standard Webhooks signature check (Smartlead help-centre article 470, read 2026-12-01): HMAC-SHA256
 * over `${webhook-id}.${webhook-timestamp}.${raw body}` with the base64 key after `whsec_`; the header
 * holds one or more space-separated `v1,<base64>` signatures. Stale timestamps are refused.
 */
export async function verifyStandardWebhook(
  secret: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  rawBody: string,
  nowSeconds: number,
  toleranceSeconds: number,
): Promise<"ok" | "missing_headers" | "stale" | "bad_signature"> {
  if (!headers.id || !headers.timestamp || !headers.signature) return "missing_headers";
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) return "stale";
  const keyB64 = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const keyBytes = Uint8Array.from(atob(keyB64), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${headers.id}.${headers.timestamp}.${rawBody}`),
    ),
  );
  const expected = btoa(String.fromCharCode(...mac));
  const given = headers.signature
    .split(" ")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("v1,"))
    .map((s) => s.slice(3));
  // Constant-time compare per candidate.
  const same = (a: string, b: string) => {
    if (a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
  };
  return given.some((g) => same(g, expected)) ? "ok" : "bad_signature";
}

/** Signs a payload the way Smartlead does (tests and the gate's forged/replayed webhook checks). */
export async function signStandardWebhook(
  secret: string,
  id: string,
  timestamp: string,
  rawBody: string,
) {
  const keyB64 = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const keyBytes = Uint8Array.from(atob(keyB64), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`),
    ),
  );
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}
