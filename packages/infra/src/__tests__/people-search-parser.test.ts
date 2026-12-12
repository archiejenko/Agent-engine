import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseResponse,
  parseTregPeopleSearch,
  ResponseFormatError,
} from "../integration-parsers.ts";

/**
 * Known bias #50 fix (Archie, 2026-12-07): treg's people search on a US business's own domain gives a
 * NAME only. The rows are directory listings (treg skill.md, read 2026-12-07): a listed email is
 * unconfirmed, so it is dropped with phones, LinkedIn URLs, locations and raw.
 */
const FIX = join(import.meta.dirname, "../../../ports/fixtures/treg");
const body = (f: string) => JSON.parse(readFileSync(join(FIX, f), "utf8")).body;

describe("bias #50: treg people-search parser", () => {
  it("passes: keeps the name, title and employer domain, nothing else", () => {
    const r = parseTregPeopleSearch(body("people-search-hit.json"));
    expect(r).toEqual({
      people: [
        { full_name: "Maria Lopez", title: "Owner", company_domain: "bayshoreplumbing.com" },
      ],
      provider: "blitzapi",
    });
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/@|linkedin|555|Tampa/i);
    expect(parseResponse("treg_people_search", body("people-search-hit.json"))).toEqual(r);
  });

  it("passes: a miss is an empty list", () => {
    expect(parseTregPeopleSearch(body("people-search-miss.json")).people).toEqual([]);
  });

  it("fails: a row with only a first name, or no name, is dropped; a non-list is format drift", () => {
    const r = parseTregPeopleSearch({
      output: {
        people: [
          { first_name: "Maria", title: "Owner" },
          { title: "Owner" },
          {
            first_name: "Sam",
            last_name: "Hill",
            job_title: "Owner",
            company: { domain: "https://www.X.com/a" },
          },
        ],
      },
    });
    expect(r.people).toEqual([{ full_name: "Sam Hill", title: "Owner", company_domain: "x.com" }]);
    expect(() => parseTregPeopleSearch({ output: { people: "Maria" } })).toThrow(
      ResponseFormatError,
    );
  });
});
