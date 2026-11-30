import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  contrastRatio,
  loadChSicCodes,
  loadMissionSectors,
  loadMissionStepsConfig,
  loadMissionsConfig,
  loadPlacesConfig,
  loadTokens,
  loadUniverseConfig,
  missionSectorFor,
  placeFor,
  placeOfLads,
  sectorCodesMissingFromCh,
} from "./index.ts";

const ROOT = join(import.meta.dirname, "../../..");

describe("mission sectors (D2)", () => {
  it("are exactly the approved six, at 5-digit level", () => {
    expect(Object.fromEntries(loadMissionSectors().sectors.map((s) => [s.key, s.sic]))).toEqual({
      dental: ["86230"],
      joinery: ["16230", "43320"],
      plumbing: ["43220"],
      electrical: ["43210"],
      cafes: ["56102"],
      accountants: ["69201", "69202", "69203"],
    });
  });

  it("every code is on the Companies House condensed list (fails if one is missing)", () => {
    const ch = loadChSicCodes();
    expect(ch.codes.length).toBeGreaterThan(700);
    expect(sectorCodesMissingFromCh()).toEqual([]);
    // The check really bites: a made-up code is reported.
    const bad = loadMissionSectors();
    expect(
      sectorCodesMissingFromCh({
        ...bad,
        sectors: [{ key: "x", label: "X", sic: ["00001"] }],
      }),
    ).toEqual(["00001"]);
    const desc = new Map(ch.codes.map((c) => [c.code, c.description]));
    expect(desc.get("86230")).toBe("Dental practice activities");
    expect(desc.get("56102")).toMatch(/restaurants and cafes/i);
  });

  it("licensed restaurants and take-aways stay out of Cafes", () => {
    expect(missionSectorFor(["56101"])).toBe("other");
    expect(missionSectorFor(["56103"])).toBe("other");
    expect(missionSectorFor(["56102"])).toBe("cafes");
  });

  it("a company takes the sector of its first matching code; no match is 'other'", () => {
    expect(missionSectorFor(["62012", "43220", "43210"])).toBe("plumbing");
    expect(missionSectorFor(["43210", "43220"])).toBe("electrical");
    expect(missionSectorFor([])).toBe("other");
  });

  it("refuses a code in two sectors", () => {
    const m = loadMissionSectors();
    expect(() =>
      loadMissionSectors({
        ...m,
        sectors: [...m.sectors.slice(0, 5), { key: "dup", label: "Dup", sic: ["86230"] }],
      }),
    ).toThrow(/two mission sectors/);
  });
});

describe("places", () => {
  it("names every Greater Manchester borough the universe uses", () => {
    const u = loadUniverseConfig();
    for (const lad of u.region.lad_codes) expect(placeFor(lad).place).not.toBeNull();
    expect(placeFor("E08000003")).toEqual({
      place: "Manchester",
      place_kind: "borough",
      place_source: "lad:E08000003",
    });
  });

  it("never guesses an unknown or missing LAD", () => {
    expect(placeFor("E06000001")).toEqual({ place: null, place_kind: null, place_source: null });
    expect(placeFor(null).place).toBeNull();
  });

  it("names a mission's place: one borough, the whole region, or a count", () => {
    expect(placeOfLads(["E08000007"])).toBe("Stockport");
    expect(placeOfLads(loadPlacesConfig().regions[0]?.lads ?? [])).toBe("Greater Manchester");
    expect(placeOfLads(["E08000001", "E08000002"])).toBe("2 places");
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

describe("design tokens", () => {
  const t = loadTokens();
  const bgs = [t.base.ink, t.base.panel, t.base.raised];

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

  it("every status that shares a hue family with a sector carries a non-colour cue", () => {
    expect(t.status_cue).toEqual({
      live: "halo",
      earning: "ring",
      needs_you: "tag",
      broken: "tag",
      dry_run: "tag",
    });
  });

  it("text and muted pass 4.5:1 on every background", () => {
    for (const bg of bgs) {
      expect(contrastRatio(t.base.text, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.base.muted, bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("status and sector inks pass 4.5:1 on ink and panel", () => {
    for (const c of [...Object.values(t.status), ...Object.values(t.sector)])
      for (const bg of [t.base.ink, t.base.panel])
        expect(contrastRatio(c, bg), `${c} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it("faint is for axes only: 3:1 (graphics) everywhere, but under 4.5:1 on raised", () => {
    for (const bg of bgs) expect(contrastRatio(t.base.faint, bg)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(t.base.faint, t.base.raised)).toBeLessThan(4.5);
  });

  it("the type scale never goes under 11 px", () => {
    expect(Math.min(...t.type_scale)).toBe(11);
  });

  it("matches the contrast figures in the plan", () => {
    expect(contrastRatio(t.base.muted, t.base.ink)).toBeCloseTo(6.53, 2);
    expect(contrastRatio(t.base.faint, t.base.raised)).toBeCloseTo(4.19, 2);
  });
});
