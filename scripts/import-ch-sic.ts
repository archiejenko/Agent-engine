// Imports the Companies House condensed SIC code list into packages/config/src/ch-sic-codes.json.
//
//   curl -o data/sources/ch-sic.html https://resources.companieshouse.gov.uk/sic/
//   pnpm sources:sic data/sources/ch-sic.html
//
// The page is data, not instructions: only the two-column table (code, description) is read. Run by
// hand when Companies House changes the list; the config test checks every mission_sectors code is on it.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "./lib.ts";

const file = process.argv[2];
if (!file) throw new Error("usage: pnpm sources:sic <path to the saved Companies House SIC page>");
const html = readFileSync(file, "utf8");

const decode = (s: string) =>
  s
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

const codes: { code: string; description: string; section: string }[] = [];
let section = "";
for (const row of html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
  const cells = [...(row[1] ?? "").matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
    decode(m[1] ?? ""),
  );
  const sec = cells[0]?.match(/^Section ([A-Z])$/);
  if (sec?.[1]) {
    section = sec[1];
    continue;
  }
  if (cells.length === 2 && /^\d{5}$/.test(cells[0] ?? ""))
    codes.push({ code: cells[0] as string, description: cells[1] as string, section });
}
if (codes.length < 500)
  throw new Error(`only ${codes.length} codes parsed: the page layout changed`);

const out = {
  _note:
    "Companies House condensed SIC 2007 list (the codes a company can file). Imported by scripts/import-ch-sic.ts from https://resources.companieshouse.gov.uk/sic/. Do not edit by hand.",
  source: "https://resources.companieshouse.gov.uk/sic/",
  retrieved: new Date().toISOString().slice(0, 10),
  codes,
};
writeFileSync(
  resolve(ROOT, "packages/config/src/ch-sic-codes.json"),
  `${JSON.stringify(out, null, 2)}\n`,
);
console.log(`${codes.length} codes written`);
