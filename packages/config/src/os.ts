import {
  type IndustryCode,
  industryCodeKey,
  MissionStep,
  MissionTargets,
  sic2007,
} from "@ae/contracts";
import { z } from "zod";
import chSicJson from "./ch-sic-codes.json" with { type: "json" };
import missionStepsJson from "./mission-steps.json" with { type: "json" };
import missionsJson from "./missions.json" with { type: "json" };
import naicsJson from "./naics-2022.json" with { type: "json" };
import placesJson from "./places.json" with { type: "json" };
import sicSectorsJson from "./sic-sectors.json" with { type: "json" };
import tokensJson from "./tokens.json" with { type: "json" };
import usPlacesJson from "./us-places.json" with { type: "json" };

/** Agent Engine OS config (brain/build-reports/os-missions-plan.md): sectors, places, steps, tokens. */

const withoutNote = (raw: unknown) => {
  if (!raw || typeof raw !== "object") return raw;
  const { _note: _, ...rest } = raw as Record<string, unknown>;
  return rest;
};

const SIC5 = z.string().regex(/^\d{5}$/);
const KEY = z.string().regex(/^[a-z][a-z0-9_]*$/);
const HEX = z.string().regex(/^#[0-9A-Fa-f]{6}$/);

// ---- Companies House SIC list -------------------------------------------------------------------

export const ChSicCodes = z.object({
  source: z.url(),
  retrieved: z.iso.date(),
  codes: z
    .array(z.object({ code: SIC5, description: z.string().min(2), section: z.string().length(1) }))
    .min(500),
});
export type ChSicCodes = z.infer<typeof ChSicCodes>;
export function loadChSicCodes(raw: unknown = chSicJson): ChSicCodes {
  return ChSicCodes.parse(withoutNote(raw));
}

// ---- Mission sectors (D2, country-aware C2) ------------------------------------------------------

const SystemCodes = z.discriminatedUnion("system", [
  z.object({ system: z.literal("sic"), version: z.literal("2007"), codes: z.array(SIC5).min(1) }),
  z.object({
    system: z.literal("naics"),
    version: z.literal("2022"),
    codes: z.array(z.string().regex(/^\d{6}$/)).min(1),
  }),
]);

export const MissionSectors = z
  .object({
    version: z.number().int().min(1),
    sectors: z
      .array(z.object({ key: KEY, label: z.string().min(2), codes: z.array(SystemCodes).min(1) }))
      .min(1)
      .max(6),
    other: z.object({ key: z.literal("other"), label: z.string() }),
    unclassified: z.object({ key: z.literal("unclassified"), label: z.string() }),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    for (const s of m.sectors)
      for (const g of s.codes)
        for (const c of g.codes) {
          const key = `${g.system}:${g.version}:${c}`;
          if (seen.has(key))
            ctx.addIssue({ code: "custom", message: `${key} is in two mission sectors` });
          seen.add(key);
        }
    if (new Set(m.sectors.map((s) => s.key)).size !== m.sectors.length)
      ctx.addIssue({ code: "custom", message: "duplicate mission sector key" });
  });
export type MissionSectors = z.infer<typeof MissionSectors>;

export function loadMissionSectors(
  raw: unknown = (sicSectorsJson as { mission_sectors?: unknown }).mission_sectors,
): MissionSectors {
  return MissionSectors.parse(withoutNote(raw));
}

/** Every code of one system and version in the sector map. */
export function sectorCodes(
  system: IndustryCode["system"],
  version: IndustryCode["version"],
  m: MissionSectors = loadMissionSectors(),
): string[] {
  return m.sectors.flatMap((s) =>
    s.codes.filter((g) => g.system === system && g.version === version).flatMap((g) => g.codes),
  );
}

export interface SectorOf {
  /** A sector key, "other" (codes, none of ours) or "unclassified" (no codes at all). */
  sector: string;
  /** The code that decided it, as system:version:code (null when unclassified). */
  source: string | null;
}

/**
 * The mission sector of a company: its first industry code (same system and version) that's in a
 * sector; "other" when it has codes but none match; "unclassified" when it has none.
 */
export function classifySector(
  codes: IndustryCode[],
  m: MissionSectors = loadMissionSectors(),
): SectorOf {
  if (!codes.length) return { sector: m.unclassified.key, source: null };
  for (const c of codes) {
    const hit = m.sectors.find((s) =>
      s.codes.some(
        (g) => g.system === c.system && g.version === c.version && g.codes.includes(c.code),
      ),
    );
    if (hit) return { sector: hit.key, source: industryCodeKey(c) };
  }
  return { sector: m.other.key, source: industryCodeKey(codes[0] as IndustryCode) };
}

/** UK shorthand: the sector key for a list of SIC 2007 codes. */
export function missionSectorFor(
  sicCodes: string[],
  m: MissionSectors = loadMissionSectors(),
): string {
  return classifySector(
    sicCodes.map((c) => sic2007(String(c).trim())),
    m,
  ).sector;
}

/** Every SIC code in the sector map that isn't on the Companies House list (should be none). */
export function sectorCodesMissingFromCh(
  m: MissionSectors = loadMissionSectors(),
  ch: ChSicCodes = loadChSicCodes(),
): string[] {
  const known = new Set(ch.codes.map((c) => c.code));
  return sectorCodes("sic", "2007", m).filter((c) => !known.has(c));
}

export const Naics2022 = z.object({
  system: z.literal("naics"),
  version: z.literal("2022"),
  source: z.url(),
  retrieved: z.iso.date(),
  codes: z
    .array(z.object({ code: z.string().regex(/^\d{6}$/), title: z.string().min(2) }))
    .min(900),
});
export type Naics2022 = z.infer<typeof Naics2022>;
export function loadNaics2022(raw: unknown = naicsJson): Naics2022 {
  return Naics2022.parse(withoutNote(raw));
}

/** Every NAICS code in the sector map that isn't on the Census NAICS 2022 list (should be none). */
export function sectorCodesMissingFromNaics(
  m: MissionSectors = loadMissionSectors(),
  n: Naics2022 = loadNaics2022(),
): string[] {
  const known = new Set(n.codes.map((c) => c.code));
  return sectorCodes("naics", "2022", m).filter((c) => !known.has(c));
}

// ---- Places -------------------------------------------------------------------------------------

const LAD = z.string().regex(/^[ENSW]\d{8}$/);
const FIPS = z.string().regex(/^\d{5}$/);
export const PlacesConfig = z.object({
  version: z.number().int().min(1),
  places: z.array(
    z.object({ lad: LAD, name: z.string().min(2), kind: z.enum(["borough", "county"]) }),
  ),
  regions: z.array(z.object({ name: z.string().min(2), lads: z.array(LAD).min(2) })),
  us_states: z.array(z.string().regex(/^[A-Z]{2}$/)),
  us_state_names: z.record(z.string().regex(/^[A-Z]{2}$/), z.string().min(2)),
});
export type PlacesConfig = z.infer<typeof PlacesConfig>;
export function loadPlacesConfig(raw: unknown = placesJson): PlacesConfig {
  const p = PlacesConfig.parse(withoutNote(raw));
  if (new Set(p.places.map((x) => x.lad)).size !== p.places.length)
    throw new Error("places.json: a LAD is listed twice");
  for (const st of p.us_states)
    if (!p.us_state_names[st]) throw new Error(`places.json: no name for US state ${st}`);
  return p;
}

export const UsPlaces = z.object({
  states: z.array(z.string().regex(/^[A-Z]{2}$/)),
  sources: z.array(z.object({ url: z.url(), retrieved: z.iso.date(), version: z.string() })),
  counties: z.array(z.object({ fips: FIPS, name: z.string().min(2), state: z.string().length(2) })),
  zcta: z.record(
    z.string().regex(/^\d{5}$/),
    z.object({
      fips: FIPS,
      share: z.number().min(0).max(1),
      counties: z.number().int().min(1),
      approximate: z.boolean(),
    }),
  ),
});
export type UsPlaces = z.infer<typeof UsPlaces>;
export function loadUsPlaces(raw: unknown = usPlacesJson): UsPlaces {
  return UsPlaces.parse(withoutNote(raw));
}

export interface PlaceOf {
  place: string | null;
  place_kind: "borough" | "county" | null;
  /** The LAD (UK) or 5-digit county FIPS (US). */
  place_code: string | null;
  /** How it was found: lad:<code>, zcta:<zip> (one county) or zcta-majority:<zip>, or why not. */
  place_source: string | null;
  /** True when a ZIP's ZCTA crosses county lines and the largest-overlap county was taken. */
  approximate: boolean;
}

const NO_PLACE: PlaceOf = {
  place: null,
  place_kind: null,
  place_code: null,
  place_source: null,
  approximate: false,
};

/** UK: the place for a registered office's LAD; never guessed (null when the LAD isn't known). */
export function placeFor(lad: string | null, p: PlacesConfig = loadPlacesConfig()): PlaceOf {
  const hit = lad ? p.places.find((x) => x.lad === lad) : undefined;
  return hit
    ? {
        place: hit.name,
        place_kind: hit.kind,
        place_code: hit.lad,
        place_source: `lad:${hit.lad}`,
        approximate: false,
      }
    : NO_PLACE;
}

/**
 * US: the county for a ZIP code, through the Census ZCTA that has the same five digits. A ZCTA is an
 * approximation of a ZIP, not the ZIP itself: a ZIP with no ZCTA (PO boxes, single buildings) gets no
 * place, and a ZCTA that crosses county lines gives the largest-overlap county, flagged approximate.
 */
export function usPlaceForZip(zip: string | null, u: UsPlaces = loadUsPlaces()): PlaceOf {
  const five = zip?.trim().match(/^(\d{5})(?:-\d{4})?$/)?.[1];
  if (!five) return { ...NO_PLACE, place_source: zip ? "zip-unreadable" : null };
  const z = u.zcta[five];
  if (!z) return { ...NO_PLACE, place_source: `zip-without-zcta:${five}` };
  const county = u.counties.find((c) => c.fips === z.fips);
  if (!county) return { ...NO_PLACE, place_source: `county-unknown:${z.fips}` };
  return {
    place: county.name,
    place_kind: "county",
    place_code: county.fips,
    place_source: `${z.approximate ? "zcta-majority" : "zcta"}:${five}`,
    approximate: z.approximate,
  };
}

/**
 * A mission's place from the places it works in (LADs or county FIPS): one place, a whole named UK
 * region, a whole US state, or "N places".
 */
export function placeOfCodes(
  codes: string[],
  p: PlacesConfig = loadPlacesConfig(),
  u: UsPlaces = loadUsPlaces(),
): string | null {
  const unique = [...new Set(codes)];
  if (unique.length === 0) return null;
  const name = (c: string) =>
    /^\d{5}$/.test(c) ? (u.counties.find((x) => x.fips === c)?.name ?? null) : placeFor(c, p).place;
  if (unique.length === 1) return name(unique[0] as string);
  const region = p.regions.find(
    (r) => r.lads.length === unique.length && r.lads.every((l) => unique.includes(l)),
  );
  if (region) return region.name;
  for (const st of p.us_states) {
    const all = u.counties.filter((c) => c.state === st).map((c) => c.fips);
    if (all.length === unique.length && all.every((f) => unique.includes(f)))
      return p.us_state_names[st] ?? st;
  }
  return `${unique.length} places`;
}

/** UK shorthand kept from M0: a mission's place from its LADs. */
export const placeOfLads = (lads: string[], p: PlacesConfig = loadPlacesConfig()) =>
  placeOfCodes(lads, p);

// ---- Missions -----------------------------------------------------------------------------------

export const MissionsConfig = z.object({
  version: z.number().int().min(1),
  mission_statuses: z.array(z.string()).min(1),
  default_targets: MissionTargets,
  live_window_seconds: z.number().int().min(10).max(3600),
  reason_max_chars: z.number().int().min(20).max(200),
  retention_days: z.number().int().min(1).max(365),
  live: z.object({
    sse_poll_seconds: z.number().min(1).max(30),
    sse_window_seconds: z.number().min(10).max(300),
    poll_fallback_seconds: z.number().min(5).max(300),
    batch: z.number().int().min(1).max(500),
  }),
  radar_max_dots: z.number().int().min(100),
  best_sector_min_spend_gbp: z.number().min(0),
  runway_warn_days: z.number().int().min(1),
  spend_warn_share: z.number().min(0).max(1),
  /** UI Phase 1: the Hub hides the reply rate until this many sends (assumed, from the mockup). */
  hub: z.object({
    reply_rate_min_sends: z.number().int().min(1),
    /** Gate review of UI Phases 2–3: the Needs-you order and its grouped cards (worked out in code). */
    needs_you: z.object({
      tiers: z
        .array(z.object({ key: z.string().min(1), types: z.array(z.string().min(1)).min(1) }))
        .min(1)
        .refine((t) => t.some((x) => x.types.includes("*")), 'one tier must be "*"'),
      reply_playbooks: z.array(z.string().min(1)),
      groups: z.array(
        z.object({
          key: z.string().regex(/^[a-z_]+$/),
          one: z.string().min(1),
          many: z.string().min(1),
          types: z.array(z.string().min(1)).min(1),
          max_stake_gbp: z.number().nonnegative(),
          min_count: z.number().int().min(2),
        }),
      ),
      shown: z.number().int().min(1),
    }),
  }),
  /**
   * UI Phase 3: the CRM Health checks' thresholds (all assumed). Healthy / At risk / Too early is worked
   * out in code from these, never by a model.
   */
  health: z.object({
    assumed: z.boolean(),
    queue_window_days: z.number().int().min(1),
    lead_burn_at_risk: z.number().min(0).max(1),
    bounce_at_risk: z.number().min(0).max(1),
    complaint_at_risk: z.number().min(0).max(1),
    stage_age_at_risk_days: z.number().min(0),
    reply_to_customer_min_replies: z.number().int().min(1),
    reply_to_customer_target: z.number().min(0).max(1),
    holdout_min_closed: z.number().int().min(1),
    cost_per_reply_target_gbp: z.number().nonnegative(),
  }),
});
export type MissionsConfig = z.infer<typeof MissionsConfig>;
export function loadMissionsConfig(raw: unknown = missionsJson): MissionsConfig {
  return MissionsConfig.parse(withoutNote(raw));
}

export const MissionStepsConfig = z
  .object({
    version: z.number().int().min(1),
    steps: z.record(MissionStep, z.object({ label: z.string(), agent: z.string().min(1).max(40) })),
    reason_codes: z.record(KEY, z.string()),
    nodes: z.record(
      z.string().regex(/^[a-z0-9-]+$/),
      z.record(
        KEY,
        z.object({
          step: MissionStep,
          agent: z.string().min(1).max(40),
          action: z.string().min(3).max(120),
        }),
      ),
    ),
  })
  .superRefine((c, ctx) => {
    for (const s of MissionStep.options)
      if (!c.steps[s]) ctx.addIssue({ code: "custom", message: `step ${s} has no label` });
  });
export type MissionStepsConfig = z.infer<typeof MissionStepsConfig>;
export function loadMissionStepsConfig(raw: unknown = missionStepsJson): MissionStepsConfig {
  return MissionStepsConfig.parse(withoutNote(raw));
}

// ---- Design tokens ------------------------------------------------------------------------------

const STATUS = <T extends z.ZodTypeAny>(v: T) =>
  z.object({ live: v, earning: v, needs_you: v, broken: v, dry_run: v });

export const TokensConfig = z.object({
  version: z.number().int().min(1),
  base: z.object({
    bg: HEX,
    surface: HEX,
    raised: HEX,
    line: HEX,
    /** Button outlines (the mockup's secondary buttons). */
    line_strong: HEX,
    ink: HEX,
    muted: HEX,
    faint: HEX,
    action: HEX,
    on_action: HEX,
    tint: HEX,
    /** Secondary text in lists (funnel stages). */
    ink_soft: HEX,
    /** Empty bar tracks and row dividers. */
    track: HEX,
    /** The halo round an acting agent's dot. */
    halo: HEX,
    /** Money held for running calls: the bar and its legend text. */
    held: HEX,
    held_ink: HEX,
    /** The "Blocked by you" card's outline and fill. */
    warn_line: HEX,
    warn_surface: HEX,
  }),
  /** Each status's ink (text, marks) and its background (tags, cards). */
  status: STATUS(HEX),
  status_bg: STATUS(HEX),
  status_cue: z.object({
    live: z.literal("halo"),
    earning: z.literal("ring"),
    needs_you: z.literal("tag"),
    broken: z.literal("tag"),
    dry_run: z.literal("tag"),
  }),
  sector: z.record(KEY, HEX),
  font: z.object({ display: z.string(), ui: z.string() }),
  type_scale: z.array(z.number().int().min(11).max(64)).min(4),
  radius: z.object({ panel: z.number(), tile: z.number(), chip: z.number() }),
  touch_target: z.number().int().min(44),
  gutter: z.number().int().min(8),
  motion: z.object({ pulse_ms: z.number(), sweep_s: z.number(), ticker_s: z.number() }),
});
export type TokensConfig = z.infer<typeof TokensConfig>;
export function loadTokens(raw: unknown = tokensJson): TokensConfig {
  return TokensConfig.parse(withoutNote(raw));
}

/** WCAG relative luminance and contrast ratio (all maths in code, rule 4). */
export function contrastRatio(a: string, b: string): number {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
    const [r, g, bl] = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)) as [
      number,
      number,
      number,
    ];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [lo, hi] = [lum(a), lum(b)].sort((x, y) => x - y) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const kebab = (s: string) => s.replace(/_/g, "-");
const GENERATED =
  "GENERATED by scripts/gen-tokens.ts from packages/config/src/tokens.json; do not edit.";

/** tokens.json → CSS custom properties on :root (the dashboard's single colour/type/shape source). */
export function tokensCss(t: TokensConfig = loadTokens()): string {
  const lines: string[] = [`/* ${GENERATED} */`, ":root {"];
  for (const [k, v] of Object.entries(t.base)) lines.push(`  --${kebab(k)}: ${v};`);
  for (const [k, v] of Object.entries(t.status)) lines.push(`  --${kebab(k)}: ${v};`);
  for (const [k, v] of Object.entries(t.status_bg)) lines.push(`  --${kebab(k)}-bg: ${v};`);
  for (const [k, v] of Object.entries(t.sector)) lines.push(`  --sector-${kebab(k)}: ${v};`);
  lines.push(
    `  --font-display: "${t.font.display}", system-ui, -apple-system, "Segoe UI", sans-serif;`,
  );
  lines.push(`  --font-ui: "${t.font.ui}", system-ui, -apple-system, "Segoe UI", sans-serif;`);
  for (const px of t.type_scale) lines.push(`  --fs-${px}: ${px}px;`);
  for (const [k, v] of Object.entries(t.radius)) lines.push(`  --r-${k}: ${v}px;`);
  lines.push(`  --touch: ${t.touch_target}px;`);
  lines.push(`  --gutter: ${t.gutter}px;`);
  lines.push(`  --pulse-ms: ${t.motion.pulse_ms}ms;`);
  lines.push(`  --sweep-s: ${t.motion.sweep_s}s;`);
  lines.push(`  --ticker-s: ${t.motion.ticker_s}s;`);
  lines.push("}", "");
  return lines.join("\n");
}

/** tokens.json → a typed TS object, so charts (d3, Recharts) read the same values as the CSS. */
export function tokensTs(t: TokensConfig = loadTokens()): string {
  const { version: _v, ...rest } = t;
  return `// ${GENERATED}\nexport const TOKENS = ${JSON.stringify(rest, null, 2)} as const;\nexport type SectorKey = keyof typeof TOKENS.sector;\nexport type StatusKey = keyof typeof TOKENS.status;\n`;
}
