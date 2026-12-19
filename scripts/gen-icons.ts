// Renders the home-screen icons from one SVG in the token colours: the mockup's logo, a blue square
// with "AE" in white (UI Phase 1, PLAN-ui.md). Run by hand when the mark changes:
// `pnpm exec tsx scripts/gen-icons.ts`. Needs the pre-installed Chromium (Playwright).
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadTokens } from "@ae/config";
import { chromium } from "playwright";
import { ROOT } from "./lib.ts";

const t = loadTokens();
const inter = readFileSync(
  resolve(ROOT, "apps/dashboard/node_modules/@fontsource/inter/files/inter-latin-700-normal.woff2"),
).toString("base64");
/** `pad` shrinks the mark into the maskable safe zone (the inner 80%). */
const svg = (pad: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <style>@font-face{font-family:I;font-weight:700;src:url(data:font/woff2;base64,${inter})}</style>
  <rect width="512" height="512" fill="${t.base.action}"/>
  <text x="256" y="256" transform="translate(256 256) scale(${1 - pad}) translate(-256 -256)"
    text-anchor="middle" dominant-baseline="central" font-family="I" font-weight="700"
    font-size="230" fill="${t.base.on_action}">AE</text>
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
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: resolve(out, name), omitBackground: false });
}
await browser.close();
console.log(`icons written to ${out}`);
