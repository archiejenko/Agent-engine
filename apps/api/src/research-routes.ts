import { loadOriginsConfig } from "@ae/config";
import type { IcpCampaignDraft, IcpTam } from "@ae/nodes";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * Offer research (outbound Phase 4, PLAN-outbound.md §4.2): GET /api/outbound/research lists the URLs
 * researched, what was kept (only parts with quotes found on the page) and the ICPs each produced, with
 * their TAM and campaign draft. Read-only. A new research is asked for through POST
 * /api/decisions/request {kind: "icp_research", url} and approved through /decide (rule 18); ICPs are
 * hypotheses: nothing here allocates, enriches or sends. Simulated rows only with ?synthetic=1.
 */
const Query = z.object({ synthetic: z.enum(["0", "1"]).optional() });

export async function researchView(storage: Storage, o: { includeSynthetic?: boolean } = {}) {
  const oc = loadOriginsConfig();
  const rows = (await storage.offerResearch.list(20)).filter(
    (r) => o.includeSynthetic || !r.synthetic,
  );
  return {
    limits: {
      max_calls_per_url: oc.icp_research.max_calls_per_url,
      max_icps: oc.icp_research.max_icps,
      max_cost_gbp:
        Math.round(
          (oc.icp_research.max_calls_per_url * oc.icp_research.expected_cost_gbp_per_call +
            oc.icp_research.max_icps * oc.list_build.expected_cost_gbp) *
            100,
        ) / 100,
    },
    research: await Promise.all(
      rows.map(async (r) => ({
        offer_research_id: r.offer_research_id,
        url: r.url,
        status: r.status,
        calls: r.calls,
        cost_gbp: Math.round(r.cost_gbp * 10_000) / 10_000,
        summary: r.summary,
        proof: r.proof,
        pricing: r.pricing,
        created_at: r.created_at,
        synthetic: r.synthetic,
        icps: (await storage.icps.list({ offer_research_id: r.offer_research_id })).map((s) => {
          const f = s.filters as {
            name?: string;
            icp?: { pain: string; buying_trigger: string; evidence: string[] };
            tam?: IcpTam;
            campaign?: IcpCampaignDraft;
          };
          return {
            segment_id: s.segment_id,
            name: f.name ?? s.segment_id,
            market: s.market,
            label: s.label,
            pain: f.icp?.pain ?? null,
            trigger: f.icp?.buying_trigger ?? null,
            evidence: f.icp?.evidence ?? [],
            tam: f.tam ?? null,
            campaign: f.campaign ?? null,
          };
        }),
      })),
    ),
  };
}

export function mountResearch(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: { storage: (env: unknown) => Storage },
) {
  app.get("/api/outbound/research", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json(
      await researchView(deps.storage(c.env), { includeSynthetic: q.data.synthetic === "1" }),
    );
  });
}
