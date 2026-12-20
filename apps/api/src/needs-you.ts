import type { MissionsConfig } from "@ae/config";
import type { Storage } from "@ae/storage";

/**
 * Gate review of UI Phases 2–3 (Archie, 2026-12-20).
 *
 * 1. The Needs-you order: revenue impact first (the first tier in missions.json › hub.needs_you a
 *    decision matches: hot replies, then campaign launches, then everything else, then data checks),
 *    then money at stake (largest first), then deadline (soonest first). Low-stakes decisions of the
 *    grouped types (quarantine, data conflicts) collapse into one card. Worked out here, in code
 *    (rule 4); the page only lays it out. Nothing here decides anything: every answer still goes
 *    through POST /api/decisions/:id/decide (rule 18).
 * 2. No raw ticket or campaign ids on screen: a campaign is shown by its name, or "Unnamed campaign"
 *    and a short id; any other id in a title or summary is cut to its short form.
 */

type NeedsYouConfig = MissionsConfig["hub"]["needs_you"];

export interface RankableDecision {
  id: string;
  type: string;
  summary: string;
  money_at_stake_gbp: number;
  money_kind: string;
  deadline: string;
  context?: unknown;
}

/** True when the decision is a reply to a buyer who wrote back (the hot-reply card style). */
export function isHotReply(d: RankableDecision, cfg: NeedsYouConfig): boolean {
  const hot = cfg.tiers[0];
  if (hot?.key === "hot_reply" && hot.types.includes(d.type)) return true;
  const ctx = (d.context ?? {}) as { playbook?: unknown; kind?: unknown };
  return (
    (d.type === "draft" &&
      typeof ctx.playbook === "string" &&
      cfg.reply_playbooks.includes(ctx.playbook)) ||
    (d.type === "opportunity_draft" && ctx.kind === "interested_reply")
  );
}

/** The tier a decision falls in (0 = most revenue impact). A type named outright beats "*". */
export function tierOf(d: RankableDecision, cfg: NeedsYouConfig): number {
  if (isHotReply(d, cfg)) {
    const hot = cfg.tiers.findIndex((t) => t.key === "hot_reply");
    if (hot >= 0) return hot;
  }
  const named = cfg.tiers.findIndex((t) => t.types.includes(d.type));
  if (named >= 0) return named;
  return cfg.tiers.findIndex((t) => t.types.includes("*"));
}

const stakeOf = (d: RankableDecision) => (d.money_kind === "none" ? 0 : d.money_at_stake_gbp);

/** Revenue impact, then money at stake, then deadline; the id breaks any tie so the order is stable. */
export function rankDecisions<T extends RankableDecision>(open: T[], cfg: NeedsYouConfig): T[] {
  return open
    .map((d) => ({ d, tier: tierOf(d, cfg), stake: stakeOf(d), due: Date.parse(d.deadline) }))
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        b.stake - a.stake ||
        (Number.isFinite(a.due) ? a.due : Number.POSITIVE_INFINITY) -
          (Number.isFinite(b.due) ? b.due : Number.POSITIVE_INFINITY) ||
        a.d.id.localeCompare(b.d.id),
    )
    .map((x) => x.d);
}

export type NeedsYouItem<T> =
  | { kind: "decision"; hot: boolean; decision: T }
  | {
      kind: "group";
      key: string;
      /** "3 data checks". */
      label: string;
      count: number;
      ids: string[];
      types: string[];
      /** The soonest deadline in the group. */
      deadline: string;
    };

/**
 * The ranked list with low-stakes decisions of a grouped type collapsed into one card, placed where
 * the group's first decision would have been. A group with fewer than min_count stays as single cards.
 */
export function needsYouItems<T extends RankableDecision>(
  open: T[],
  cfg: NeedsYouConfig,
): NeedsYouItem<T>[] {
  const ranked = rankDecisions(open, cfg);
  const groupOf = (d: T) =>
    cfg.groups.find((g) => g.types.includes(d.type) && stakeOf(d) <= g.max_stake_gbp);
  const members = new Map<string, T[]>();
  for (const d of ranked) {
    const g = groupOf(d);
    if (g) members.set(g.key, [...(members.get(g.key) ?? []), d]);
  }
  const out: NeedsYouItem<T>[] = [];
  const placed = new Set<string>();
  for (const d of ranked) {
    const g = groupOf(d);
    const m = g ? (members.get(g.key) ?? []) : [];
    if (g && m.length >= g.min_count) {
      if (placed.has(g.key)) continue;
      placed.add(g.key);
      out.push({
        kind: "group",
        key: g.key,
        label: `${m.length} ${m.length === 1 ? g.one : g.many}`,
        count: m.length,
        ids: m.map((x) => x.id),
        types: g.types,
        deadline: m
          .map((x) => x.deadline)
          .sort((a, b) => Date.parse(a) - Date.parse(b))[0] as string,
      });
      continue;
    }
    out.push({ kind: "decision", hot: isHotReply(d, cfg), decision: d });
  }
  return out;
}

// ---- Names, never raw ids --------------------------------------------------------------------------

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/**
 * An id: a UUID (with or without a prefix such as tk_), a prefixed id with a digit in its last part
 * (opp_cmp_test_d399a7d2, cs_test_fake_6e03…), or a long run of hex. Words with underscores and no
 * digit (web_build, icp_research), company numbers and dates aren't ids.
 */
const ID = new RegExp(
  `\\b(?:(?:[a-z]+_)+)?${UUID}\\b|\\b(?:[a-z]+_)+[a-z0-9]*\\d[a-z0-9]*\\b|\\b[0-9a-f]{16,}\\b`,
  "gi",
);
const CAMPAIGN_ID = new RegExp(`\\bCampaign:? (${ID.source})`, "gi");

/** The short form of an id: the first 8 characters of its last part ("tk_17afc63f-7e59-…" → "17afc63f"). */
export function shortId(id: string): string {
  const uuid = id.match(new RegExp(UUID, "i"));
  const core = uuid ? uuid[0] : (id.split("_").pop() ?? id);
  return core.slice(0, 8);
}

/** "Unnamed campaign · 035bc8d8" when a campaign has no name. */
export const unnamedCampaign = (id: string) => `Unnamed campaign · ${shortId(id)}`;

/**
 * A campaign's name: the title of its own campaign ticket (set when Archie approved its plan), without
 * the "Campaign:" prefix. Null when it has none.
 */
export async function campaignName(storage: Storage, opportunityId: string) {
  const t = await storage.tickets.bySubject(`campaign:${opportunityId}`, "campaign");
  if (!t) return null;
  const name = t.title.replace(/^Campaign:\s*/i, "").trim();
  return name && !new RegExp(`^(?:${ID.source})$`, "i").test(name) ? name : null;
}

/**
 * Text with every id replaced: "Campaign <id>" by the campaign's name (or "Unnamed campaign · <short>"),
 * any other id by its short form.
 */
export async function withNames(storage: Storage, text: string, cache = new Map<string, string>()) {
  const ids = [...text.matchAll(CAMPAIGN_ID)].map((m) => m[1] as string);
  for (const id of ids)
    if (!cache.has(id)) cache.set(id, (await campaignName(storage, id)) ?? unnamedCampaign(id));
  return text
    .replace(CAMPAIGN_ID, (_, id: string) => {
      const name = cache.get(id) as string;
      return name.startsWith("Unnamed campaign") ? name : `Campaign ${name}`;
    })
    .replace(ID, (id) => shortId(id));
}

/** A ticket's title for the page: its campaign's name, or the title with any id cut short. */
export async function ticketName(
  storage: Storage,
  t: { title: string; subject_ref: string | null },
  cache = new Map<string, string>(),
) {
  const campaign = t.subject_ref?.match(/^campaign:(.+)$/)?.[1];
  if (campaign) {
    if (!cache.has(campaign))
      cache.set(campaign, (await campaignName(storage, campaign)) ?? unnamedCampaign(campaign));
    const name = cache.get(campaign) as string;
    return name.startsWith("Unnamed campaign") ? name : `Campaign: ${name}`;
  }
  return withNames(storage, t.title, cache);
}
