import type { Job } from "@ae/agent-runner/runtime";
import {
  loadCompaniesHouseConfig,
  loadInfraConfig,
  loadSalesLinkConfig,
  loadSmartleadConfig,
} from "@ae/config";
import { externalActionsAllowed, KeyRing } from "@ae/infra";
import { assertStripeTestMode, guardedPayments, HttpSmartleadApi, StripeCheckout } from "@ae/ports";
import { guardedFacilitator, liveRefresh } from "@ae/products";
import { HttpX402Facilitator } from "@ae/products/x402-real";
import { CompaniesHouseClient, defaultContext } from "@ae/verification";
import { requireAccess } from "./access.ts";
import { createApp } from "./app.ts";
import { kvCache } from "./cache.ts";
import { withBookmarkCookie, withD1Sessions } from "./d1-sessions.ts";
import { memoryRateLimiter, publicHostOf, type RateLimiter } from "./public-host.ts";
import {
  cloudflareWorkflowPort,
  email,
  keyFor,
  queue,
  scheduled,
  storageOf,
  telegramParts,
  wakeDepartment,
  workerKeyStore,
} from "./runtime-worker.ts";

// Composition root for Cloudflare. Bindings and vars are declared in wrangler.jsonc; secrets
// (CH_API_KEY) are Worker secrets. x402 switches on only when a REAL facilitator URL and a pay-to
// wallet are configured, and payments are refused while the kill switch is on. Card payments switch on
// only when STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET (Worker secrets) and PUBLIC_BASE_URL are set.
// Keys (v3 rule 20) are read through the key ring from Secrets Store (or a Worker secret of the same
// name). The app is rebuilt at most once a minute, so a key saved on the Keys page takes effect quickly.
let cached: { app: ReturnType<typeof createApp>; at: number } | null = null;
const REBUILD_MS = 60_000;

async function build(env: Env) {
  if (cached && Date.now() - cached.at < REBUILD_MS) return cached.app;
  const ring = new KeyRing(workerKeyStore(env), storageOf(env));
  const [stripeKey, webhookSecret, chKey, smartleadKey, smartleadSecret] = [
    await keyFor(ring, "STRIPE_SECRET_KEY"),
    await keyFor(ring, "STRIPE_WEBHOOK_SECRET"),
    await keyFor(ring, "CH_API_KEY"),
    await keyFor(ring, "SMARTLEAD_API_KEY"),
    await keyFor(ring, "SMARTLEAD_WEBHOOK_SECRET"),
  ];
  const telegram = await telegramParts(env, ring);
  const app = buildWith(env, {
    stripeKey,
    webhookSecret,
    chKey,
    smartleadKey,
    smartleadSecret,
    telegram,
  });
  cached = { app, at: Date.now() };
  return app;
}

function buildWith(
  env: Env,
  k: {
    stripeKey: string | null;
    webhookSecret: string | null;
    chKey: string | null;
    smartleadKey: string | null;
    smartleadSecret: string | null;
    telegram: Awaited<ReturnType<typeof telegramParts>>;
  },
) {
  // Core build Phase 3: Telegram's webhook. Refused (401) until the webhook secret is set; an Ask
  // reply is answered in the queue consumer at once.
  const telegram = {
    ...k.telegram,
    enqueueAsk: (e: unknown) => async (prompt_message_id: number) => {
      await (e as Env).JOBS.send({ kind: "telegram_ask", prompt_message_id });
    },
  };
  // v4 Phase 3: Smartlead's webhooks. The route refuses every delivery until the signing secret is set;
  // the client exists only with a key (pulls and block-list pushes, live only).
  const smartlead = {
    webhookSecret: k.smartleadSecret,
    api: k.smartleadKey
      ? new HttpSmartleadApi({
          apiKey: k.smartleadKey,
          baseUrl: loadSmartleadConfig().base_url,
          timeoutMs: loadSmartleadConfig().timeout_ms,
        })
      : null,
  };
  const vars = env as unknown as Record<string, string | undefined>;
  const storage = storageOf(env);
  const keys = (e: unknown) => workerKeyStore(e as Env);
  const auth = requireAccess({
    teamDomain: env.ACCESS_TEAM_DOMAIN,
    policyAud: env.ACCESS_POLICY_AUD,
    // Review fix 5: Archie's email, a Worker secret (`wrangler secret put OWNER_EMAIL`), never committed.
    ownerEmail: vars.OWNER_EMAIL,
  });
  // v2 rule 9: test mode only. A live key leaves card payments switched off (and says so in the log).
  const stripeKeyOk = (() => {
    if (!k.stripeKey) return false;
    try {
      assertStripeTestMode(k.stripeKey);
      return true;
    } catch (e) {
      console.error((e as Error).message);
      return false;
    }
  })();
  const payments =
    k.stripeKey && stripeKeyOk && k.webhookSecret && vars.PUBLIC_BASE_URL
      ? {
          // No checkout while the product can't be delivered (kill switch on).
          provider: guardedPayments(new StripeCheckout(k.stripeKey), (product) =>
            externalActionsAllowed(
              storage,
              loadInfraConfig(),
              product === "human_report"
                ? "human_report"
                : product === "claim_site"
                  ? "claim_site"
                  : "monitoring_subscription",
            ),
          ),
          webhookSecret: k.webhookSecret,
          publicBaseUrl: vars.PUBLIC_BASE_URL,
        }
      : undefined;
  // Archie's 4c conditions: claim pages answer only on PUBLIC_BASE_URL's host (an Access Bypass app;
  // checked before every deploy by scripts/check-access.ts), never on engine.ejtech.co.uk. Unset = nowhere.
  const hosts = { public: publicHostOf(vars.PUBLIC_BASE_URL) };
  // The dashboard's files: the Worker runs first for every request and serves them itself, after the
  // Access check and only on the dashboard host (follow-up 2, 2026-12-13).
  const assets = (req: Request, e: unknown) => (e as Env).ASSETS.fetch(req);
  const rl = loadSalesLinkConfig().public_rate_limit;
  const fallbackLimiter = memoryRateLimiter(rl.limit, rl.period_s);
  const claimLimiter = (e: unknown): RateLimiter =>
    (e as { CLAIM_RATE_LIMIT?: RateLimiter }).CLAIM_RATE_LIMIT ?? fallbackLimiter;
  const facilitatorUrl = vars.X402_FACILITATOR_URL;
  const payTo = vars.X402_PAY_TO;
  if (!facilitatorUrl || !payTo) {
    return createApp({
      runtime: "worker",
      keys,
      storage: (e) => storageOf(e as Env),
      cache: (e) => ((e as Env).CACHE ? kvCache((e as Env).CACHE) : null),
      workflows: (e) => cloudflareWorkflowPort(e as Env),
      // Questions on idea cards are answered by the planner in the queue consumer.
      ask: (e) => async (card_id, text, by) => {
        await (e as Env).JOBS.send({ kind: "idea_question", card_id, text, by });
        return { queued: true };
      },
      auth,
      assets,
      hosts,
      claimLimiter,
      smartlead,
      wakeDepartment: (e, d) => wakeDepartment(e as Env, d),
      telegram,
      ...(payments ? { payments } : {}),
    });
  }
  const infra = loadInfraConfig();
  const ch = loadCompaniesHouseConfig();
  return createApp({
    runtime: "worker",
    keys,
    storage: (e) => storageOf(e as Env),
    cache: (e) => ((e as Env).CACHE ? kvCache((e as Env).CACHE) : null),
    workflows: (e) => cloudflareWorkflowPort(e as Env),
    // Questions on idea cards are answered by the planner in the queue consumer.
    ask: (e) => async (card_id, text, by) => {
      await (e as Env).JOBS.send({ kind: "idea_question", card_id, text, by });
      return { queued: true };
    },
    auth,
    assets,
    hosts,
    claimLimiter,
    smartlead,
    wakeDepartment: (e, d) => wakeDepartment(e as Env, d),
    telegram,
    ...(payments ? { payments } : {}),
    x402: {
      facilitator: guardedFacilitator(new HttpX402Facilitator(facilitatorUrl), () =>
        externalActionsAllowed(storage, infra, "x402_check"),
      ),
      payTo,
      refresh: async (n) =>
        k.chKey
          ? liveRefresh(
              storage,
              defaultContext(),
              new CompaniesHouseClient({ apiKey: k.chKey, config: ch }),
              ch,
              n,
            )
          : false,
    },
  });
}

export {
  BudgetObject,
  ChangeFeed,
  DepartmentInbox,
  EngineWorkflow,
  GraphRunWorkflow,
  RunState,
} from "./runtime-worker.ts";

export default {
  async fetch(request, env, ctx) {
    // Data layer step 4: reads go through D1 sessions (replicas) that start from the caller's bookmark.
    const s = withD1Sessions(request, env as unknown as Record<string, unknown>);
    const res = await (await build(env)).fetch(request, s.env as unknown as Env, ctx);
    return withBookmarkCookie(request, res, s.bookmarks());
  },
  async scheduled(_controller, env) {
    await scheduled(env);
  },
  async email(message, env) {
    await email(message, env);
  },
  async queue(batch, env) {
    await queue(batch as MessageBatch<Job>, env);
  },
} satisfies ExportedHandler<Env>;
