// Renders the home-screen icons (missions plan M0) from one SVG in the token colours: a navy square,
// faint radar rings, one sweep line and the orange "agent acting now" dot. Run by hand when the mark
// changes: `pnpm exec tsx scripts/gen-icons.ts`. Needs the pre-installed Chromium (Playwright).
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { loadTokens } from "@ae/config";
import { chromium } from "playwright";
import { ROOT } from "./lib.ts";

const t = loadTokens();
/** `pad` shrinks the mark into the maskable safe zone (the inner 80%). */
const svg = (pad: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" fill="${t.base.ink}"/>
  <g transform="translate(256 256) scale(${1 - pad})" fill="none" stroke-linecap="round">
    <circle r="190" stroke="${t.base.line}" stroke-width="14"/>
    <circle r="126" stroke="${t.base.line}" stroke-width="14"/>
    <circle r="62" stroke="${t.base.line}" stroke-width="14"/>
    <line x1="0" y1="0" x2="134" y2="-134" stroke="${t.base.muted}" stroke-width="14"/>
    <circle cx="96" cy="-60" r="30" fill="${t.status.live}" stroke="none"/>
    <circle cx="96" cy="-60" r="48" stroke="${t.status.live}" stroke-width="8" opacity="0.5"/>
    <circle cx="-110" cy="70" r="16" fill="${t.base.text}" stroke="none"/>
    <circle cx="-40" cy="-150" r="16" fill="${t.status.earning}" stroke="none"/>
  </g>
</svg>`;

const out = resolve(ROOT, "apps/dashboard/public/icons");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();
for (const [name, size, pad] of [
  ["apple-touch-icon-180.png", 180, 0.08],
  ["icon-192.png", 192, 0.08],
  ["icon-512.png", 512, 0.08],
  ["icon-maskable-512.png", 512, 0.2],
] as const) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<html><body style="margin:0">${svg(pad).replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`,
  );
  await page.screenshot({ path: resolve(out, name), omitBackground: false });
}
await browser.close();
console.log(`icons written to ${out}`);
