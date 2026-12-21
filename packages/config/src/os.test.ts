import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { naics2022, sic2007 } from "@ae/contracts";
import { describe, expect, it } from "vitest";
import {
  classifySector,
  contrastRatio,
  loadChSicCodes,
  loadMissionSectors,
  loadMissionStepsConfig,
  loadMissionsConfig,
  loadNaics2022,
  loadPlacesConfig,
  loadTokens,
  loadUniverseConfig,
  loadUsPlaces,
  missionSectorFor,
  placeFor,
  placeOfCodes,
  placeOfLads,
  sectorCodes,
  sectorCodesMissingFromCh,
  sectorCodesMissingFromNaics,
  usPlaceForZip,
} from "./index.ts";

const ROOT = join(import.meta.dirname, "../../..");

const sic = (m: ReturnType<typeof loadMissionSectors>, key: string) =>
  m.sectors.find((s) => s.key === key)?.codes.find((g) => g.system === "sic")?.codes;

describe("mission sectors (D2, country-aware C2)", () => {
  it("UK: exactly the approved SIC 2007 codes", () => {
    expect(sectorCodes("sic", "2007")).toEqual([
      "86230",
      "16230",
      "43320",
      "43220",
      "43210",
      "56102",
      "69201",
      "69202",
      "69203",
    ]);
  });

  it("US: exactly the approved NAICS 2022 codes (payroll 541214 and restaurants stay out)", () => {
    const m = loadMissionSectors();
    expect(
      Object.fromEntries(
        m.sectors.map((s) => [s.key, s.codes.find((g) => g.system === "naics")?.codes]),
      ),
    ).toEqual({
      dental: ["621210"],
      joinery: ["321911", "321918", "238350"],
      plumbing: ["238220"],
      electrical: ["238210"],
      cafes: ["722515"],
      accountants: ["541211", "541213", "541219"],
    });
    for (const s of m.sectors)
      for (const g of s.codes)
        expect(`${g.system}:${g.version}`).toMatch(/^(sic:2007|naics:2022)$/);
  });

  it("every SIC code is on the Companies House condensed list (fails if one is missing)", () => {
    const ch = loadChSicCodes();
    expect(ch.codes.length).toBeGreaterThan(700);
    expect(sectorCodesMissingFromCh()).toEqual([]);
    const m = loadMissionSectors();
    expect(
      sectorCodesMissingFromCh({
        ...m,
        sectors: [
          { key: "x", label: "X", codes: [{ system: "sic", version: "2007", codes: ["00001"] }] },
        ],
      }),
    ).toEqual(["00001"]);
    const desc = new Map(ch.codes.map((c) => [c.code, c.description]));
    expect(desc.get("86230")).toBe("Dental practice activities");
    expect(desc.get("56102")).toMatch(/restaurants and cafes/i);
  });

  it("every NAICS code is on the Census NAICS 2022 list (fails if one is missing)", () => {
    const n = loadNaics2022();
    expect(n.version).toBe("2022");
    expect(n.codes.length).toBeGreaterThan(1000);
    expect(sectorCodesMissingFromNaics()).toEqual([]);
    const m = loadMissionSectors();
    expect(
      sectorCodesMissingFromNaics({
        ...m,
        sectors: [
          {
            key: "x",
            label: "X",
            codes: [{ system: "naics", version: "2022", codes: ["999999"] }],
          },
        ],
      }),
    ).toEqual(["999999"]);
    const title = new Map(n.codes.map((c) => [c.code, c.title]));
    expect(title.get("621210")).toBe("Offices of Dentists");
    expect(title.get("722515")).toBe("Snack and Nonalcoholic Beverage Bars");
  });

  it("licensed restaurants and take-aways stay out of Cafes, in both countries", () => {
    expect(missionSectorFor(["56101"])).toBe("other");
    expect(missionSectorFor(["56103"])).toBe("other");
    expect(missionSectorFor(["56102"])).toBe("cafes");
    expect(classifySector([naics2022("722511")]).sector).toBe("other");
    expect(classifySector([naics2022("722515")])).toEqual({
      sector: "cafes",
      source: "naics:2022:722515",
    });
  });

  it("first matching code wins; codes but no match is 'other'; no codes is 'unclassified'", () => {
    expect(missionSectorFor(["62012", "43220", "43210"])).toBe("plumbing");
    expect(missionSectorFor(["43210", "43220"])).toBe("electrical");
    expect(classifySector([sic2007("62012")])).toEqual({
      sector: "other",
      source: "sic:2007:62012",
    });
    expect(classifySector([])).toEqual({ sector: "unclassified", source: null });
    // A code only matches its own system and version: a SIC-looking NAICS code doesn't count.
    expect(classifySector([naics2022("086230")]).sector).toBe("other");
  });

  it("refuses a code in two sectors", () => {
    const m = loadMissionSectors();
    expect(() =>
      loadMissionSectors({
        ...m,
        sectors: [
          ...m.sectors.slice(0, 5),
          {
            key: "dup",
            label: "Dup",
            codes: [{ system: "sic", version: "2007", codes: ["86230"] }],
          },
        ],
      }),
    ).toThrow(/two mission sectors/);
    expect(sic(m, "dental")).toEqual(["86230"]);
  });
});

describe("places", () => {
  it("UK: names every Greater Manchester borough the universe uses", () => {
    const u = loadUniverseConfig();
    for (const lad of u.region.lad_codes) expect(placeFor(lad).place).not.toBeNull();
    expect(placeFor("E08000003")).toEqual({
      place: "Manchester",
      place_kind: "borough",
      place_code: "E08000003",
      place_source: "lad:E08000003",
      approximate: false,
    });
  });

  it("UK: never guesses an unknown or missing LAD", () => {
    expect(placeFor("E06000001").place).toBeNull();
    expect(placeFor(null).place).toBeNull();
  });

  it("US: every Florida county by 5-digit FIPS, from the committed Census files", () => {
    const u = loadUsPlaces();
    expect(u.states).toEqual(["FL"]);
    expect(u.counties.filter((c) => c.state === "FL")).toHaveLength(67);
    for (const c of u.counties) expect(c.fips).toMatch(/^\d{5}$/);
    expect(u.sources.every((x) => /census\.gov/.test(x.url) && x.version === "2020")).toBe(true);
  });

  it("US: a ZIP gets its county through the matching ZCTA, with a ZIP+4 read as its five digits", () => {
    expect(usPlaceForZip("33101")).toEqual({
      place: "Miami-Dade County",
      place_kind: "county",
      place_code: "12086",
      place_source: "zcta:33101",
      approximate: false,
    });
    expect(usPlaceForZip("33101-1234").place_code).toBe("12086");
  });

  it("US: a ZCTA across county lines takes the largest-overlap county, flagged approximate", () => {
    const u = loadUsPlaces();
    const [zip, z] = Object.entries(u.zcta).find(([, v]) => v.approximate) ?? [];
    expect(zip && z).toBeTruthy();
    const p = usPlaceForZip(zip as string);
    expect(p.approximate).toBe(true);
    expect(p.place_code).toBe(z?.fips);
    expect(p.place_source).toBe(`zcta-majority:${zip}`);
    expect(z?.share).toBeGreaterThanOrEqual(0.5 / (z?.counties ?? 1));
  });

  it("US: a ZIP with no ZCTA, or an unreadable one, gets no place (never guessed)", () => {
    expect(usPlaceForZip("33199")).toMatchObject({
      place: null,
      place_source: "zip-without-zcta:33199",
    });
    expect(usPlaceForZip("Miami")).toMatchObject({ place: null, place_source: "zip-unreadable" });
    expect(usPlaceForZip(null).place).toBeNull();
  });

  it("names a mission's place: one place, a whole region or state, or a count", () => {
    expect(placeOfLads(["E08000007"])).toBe("Stockport");
    expect(placeOfLads(loadPlacesConfig().regions[0]?.lads ?? [])).toBe("Greater Manchester");
    expect(placeOfLads(["E08000001", "E08000002"])).toBe("2 places");
    expect(placeOfCodes(["12086"])).toBe("Miami-Dade County");
    expect(
      placeOfCodes(
        loadUsPlaces()
          .counties.filter((c) => c.state === "FL")
          .map((c) => c.fips),
      ),
    ).toBe("Florida");
    expect(placeOfCodes(["12086", "12011"])).toBe("2 places");
    expect(placeOfLads([])).toBeNull();
  });
});

describe("missions and steps config", () => {
  it("loads, with assumed default targets", () => {
    const m = loadMissionsConfig();
    expect(m.mission_statuses).toEqual(["approved", "running", "paused", "scaled"]);
    expect(m.default_targets.reply_rate).toBe(0.04);
    expect(m.reason_max_chars).toBeLessThanOrEqual(120);
  });

  it("every mapped node exists in its playbook graph", () => {
    const graphs = new Map<string, Set<string>>();
    for (const dir of readdirSync(join(ROOT, "playbooks"))) {
      try {
        const g = JSON.parse(readFileSync(join(ROOT, "playbooks", dir, "graph.json"), "utf8")) as {
          graphId: string;
          nodes: { id: string }[];
        };
        graphs.set(g.graphId, new Set(g.nodes.map((n) => n.id)));
      } catch {
        // a playbook without a graph
      }
    }
    const steps = loadMissionStepsConfig();
    for (const [graph, nodes] of Object.entries(steps.nodes)) {
      expect(graphs.has(graph), graph).toBe(true);
      for (const id of Object.keys(nodes))
        expect(graphs.get(graph)?.has(id), `${graph}.${id}`).toBe(true);
    }
  });
});

describe("design tokens (light theme, PLAN-ui.md Phase 1)", () => {
  const t = loadTokens();
  const bgs = [t.base.bg, t.base.surface, t.base.raised, t.base.tint];

  it("uses the mockup's colours exactly", () => {
    expect(t.base).toMatchObject({
      bg: "#FFFFFF",
      ink: "#0F172A",
      muted: "#475569",
      line: "#E2E8F0",
      action: "#1D4ED8",
      tint: "#EFF6FF",
    });
    expect([t.status.earning, t.status_bg.earning]).toEqual(["#166534", "#DCFCE7"]);
    expect([t.status.needs_you, t.status_bg.needs_you]).toEqual(["#92400E", "#FEF3C7"]);
    expect([t.status.broken, t.status_bg.broken]).toEqual(["#991B1B", "#FEE2E2"]);
    expect(t.font).toEqual({ display: "Inter", ui: "Inter" });
  });

  it("every mission sector has an ink, plus 'other'", () => {
    for (const s of loadMissionSectors().sectors) expect(t.sector[s.key], s.key).toBeDefined();
    expect(t.sector.other).toBeDefined();
  });

  it("status colours mean one thing: none repeats, none is a sector ink", () => {
    // dry_run is muted grey by design (a quiet state), so only the four loud states must be unique.
    const loud = [t.status.live, t.status.earning, t.status.needs_you, t.status.broken];
    expect(new Set(loud).size).toBe(4);
    for (const c of loud) expect(Object.values(t.sector)).not.toContain(c);
  });

  it("every status carries a non-colour cue", () => {
    expect(t.status_cue).toEqual({
      live: "halo",
      earning: "ring",
      needs_you: "tag",
      broken: "tag",
      dry_run: "tag",
    });
  });

  it("ink and muted pass 4.5:1 on every background", () => {
    for (const bg of bgs) {
      expect(contrastRatio(t.base.ink, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.base.muted, bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the action blue passes 4.5:1 as text on every background, and white passes on it", () => {
    for (const bg of bgs) expect(contrastRatio(t.base.action, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(t.base.on_action, t.base.action)).toBeGreaterThanOrEqual(4.5);
  });

  it("each status ink passes 4.5:1 on its own background and on the page", () => {
    for (const k of Object.keys(t.status) as (keyof typeof t.status)[]) {
      expect(contrastRatio(t.status[k], t.status_bg[k]), k).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.status[k], t.base.bg), k).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("sector inks pass 4.5:1 on the page and raised surfaces", () => {
    for (const c of Object.values(t.sector))
      for (const bg of [t.base.bg, t.base.raised])
        expect(contrastRatio(c, bg), `${c} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it("the mockup's secondary shades: held text, soft ink and the blocked card pass 4.5:1", () => {
    expect(contrastRatio(t.base.held_ink, t.base.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(t.base.ink_soft, t.base.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(t.status.needs_you, t.base.warn_surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(t.base.ink, t.base.warn_surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("faint is for axes only: 3:1 (graphics) on the page, but under 4.5:1", () => {
    for (const bg of [t.base.bg, t.base.raised])
      expect(contrastRatio(t.base.faint, bg)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(t.base.faint, t.base.bg)).toBeLessThan(4.5);
  });

  it("the type scale never goes under 11 px", () => {
    expect(Math.min(...t.type_scale)).toBe(11);
  });
});
