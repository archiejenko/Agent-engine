import { MissionStep, MissionTargets } from "@ae/contracts";
import { z } from "zod";
import chSicJson from "./ch-sic-codes.json" with { type: "json" };
import missionStepsJson from "./mission-steps.json" with { type: "json" };
import missionsJson from "./missions.json" with { type: "json" };
import placesJson from "./places.json" with { type: "json" };
import sicSectorsJson from "./sic-sectors.json" with { type: "json" };
import tokensJson from "./tokens.json" with { type: "json" };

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

// ---- Mission sectors (D2) -----------------------------------------------------------------------

export const MissionSectors = z
  .object({
    version: z.number().int().min(1),
    sectors: z
      .array(z.object({ key: KEY, label: z.string().min(2), sic: z.array(SIC5).min(1) }))
      .min(1)
      .max(6),
    other: z.object({ key: z.literal("other"), label: z.string() }),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    for (const s of m.sectors)
      for (const c of s.sic) {
        if (seen.has(c))
          ctx.addIssue({ code: "custom", message: `SIC ${c} is in two mission sectors` });
        seen.add(c);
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

/** The mission sector of a company: its first SIC code that's in a sector, else "other". */
export function missionSectorFor(
  sicCodes: string[],
  m: MissionSectors = loadMissionSectors(),
): string {
  for (const code of sicCodes) {
    const hit = m.sectors.find((s) => s.sic.includes(String(code).trim()));
    if (hit) return hit.key;
  }
  return m.other.key;
}

/** Every code in the sector map that isn't on the Companies House list (should be none). */
export function sectorCodesMissingFromCh(
  m: MissionSectors = loadMissionSectors(),
  ch: ChSicCodes = loadChSicCodes(),
): string[] {
  const known = new Set(ch.codes.map((c) => c.code));
  return m.sectors.flatMap((s) => s.sic).filter((c) => !known.has(c));
}

// ---- Places -------------------------------------------------------------------------------------

const LAD = z.string().regex(/^[ENSW]\d{8}$/);
export const PlacesConfig = z.object({
  version: z.number().int().min(1),
  places: z.array(
    z.object({ lad: LAD, name: z.string().min(2), kind: z.enum(["borough", "county"]) }),
  ),
  regions: z.array(z.object({ name: z.string().min(2), lads: z.array(LAD).min(2) })),
});
export type PlacesConfig = z.infer<typeof PlacesConfig>;
export function loadPlacesConfig(raw: unknown = placesJson): PlacesConfig {
  const p = PlacesConfig.parse(withoutNote(raw));
  if (new Set(p.places.map((x) => x.lad)).size !== p.places.length)
    throw new Error("places.json: a LAD is listed twice");
  return p;
}

export interface PlaceOf {
  place: string | null;
  place_kind: "borough" | "county" | null;
  place_source: string | null;
}

/** The place for a registered office's LAD: never guessed (null when the LAD isn't known). */
export function placeFor(lad: string | null, p: PlacesConfig = loadPlacesConfig()): PlaceOf {
  const hit = lad ? p.places.find((x) => x.lad === lad) : undefined;
  return hit
    ? { place: hit.name, place_kind: hit.kind, place_source: `lad:${hit.lad}` }
    : { place: null, place_kind: null, place_source: null };
}

/** A mission's place from the LADs it works in: one place, a whole named region, or "N places". */
export function placeOfLads(lads: string[], p: PlacesConfig = loadPlacesConfig()): string | null {
  const unique = [...new Set(lads)];
  if (unique.length === 0) return null;
  if (unique.length === 1) return placeFor(unique[0] ?? null, p).place;
  const region = p.regions.find(
    (r) => r.lads.length === unique.length && r.lads.every((l) => unique.includes(l)),
  );
  return region ? region.name : `${unique.length} places`;
}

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

export const TokensConfig = z.object({
  version: z.number().int().min(1),
  base: z.object({
    ink: HEX,
    panel: HEX,
    raised: HEX,
    line: HEX,
    text: HEX,
    muted: HEX,
    faint: HEX,
  }),
  status: z.object({ live: HEX, earning: HEX, needs_you: HEX, broken: HEX, dry_run: HEX }),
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
  for (const [k, v] of Object.entries(t.base)) lines.push(`  --${k}: ${v};`);
  for (const [k, v] of Object.entries(t.status)) lines.push(`  --${kebab(k)}: ${v};`);
  for (const [k, v] of Object.entries(t.sector)) lines.push(`  --sector-${kebab(k)}: ${v};`);
  lines.push(`  --font-display: "${t.font.display}", "Instrument Sans", system-ui, sans-serif;`);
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
