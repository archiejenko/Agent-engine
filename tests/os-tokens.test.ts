import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tokensCss, tokensTs } from "@ae/config";
import { describe, expect, it } from "vitest";

const THEME = join(import.meta.dirname, "../apps/dashboard/src/theme");

describe("design tokens (missions plan §6)", () => {
  it("the dashboard's CSS and TS tokens are fresh (run `pnpm gen:tokens`)", () => {
    expect(readFileSync(join(THEME, "tokens.css"), "utf8")).toBe(tokensCss());
    expect(readFileSync(join(THEME, "tokens.ts"), "utf8")).toBe(tokensTs());
  });
});
