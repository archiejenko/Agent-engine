import { describe, expect, it } from "vitest";
import { parseTregPeopleEmail } from "../integration-parsers.ts";

/**
 * Decision D12 (Archie, 2026-12-07): the people finder's own verdict feeds the US named-contact rule.
 * treg's routing contract for treg.people.email.find (read 2026-12-07) returns output.confidence (0..1,
 * each provider's scale mapped by treg) and output.verified (the provider says it checked the mailbox).
 */
const hit = (output: Record<string, unknown>) =>
  parseTregPeopleEmail({
    output: { email: "a@b.com", ...output },
    raw: { score: 99 },
    _treg: { served_by: "tomba" },
  });

describe("D12: treg people-finder parser", () => {
  it("passes: keeps treg's confidence and verified flag", () => {
    expect(hit({ confidence: 0.92, verified: true })).toMatchObject({
      confidence: 0.92,
      verified: true,
      provider: "tomba",
    });
  });

  it("fails: anything out of range or not a boolean is dropped (unknown), never clamped; raw's score is never read", () => {
    expect(hit({ confidence: 92, verified: "yes" })).toMatchObject({
      confidence: null,
      verified: null,
    });
    expect(hit({ confidence: -0.1 })).toMatchObject({ confidence: null });
    expect(hit({})).toMatchObject({ confidence: null, verified: null });
  });
});
