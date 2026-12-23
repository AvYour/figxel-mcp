// The Heroicons package [C-399] as data: per set, each icon's drawing without
// its <svg> wrapper. tools/build.mjs bakes it into dist/server.js, so the
// published package needs no node_modules; unbundled, src/server/heroicons.ts
// reads the installed package through the same function.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Outline exists only at 24 px; 20 and 16 px are solid. */
export const ICON_SETS = ["24/outline", "24/solid", "20/solid", "16/solid"];

const wrapper = (set) => {
  const size = set.split("/")[0];
  return set.endsWith("outline")
    ? `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 ${size} ${size}" stroke-width="1.5" stroke="currentColor" aria-hidden="true" data-slot="icon">`
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" fill="currentColor" aria-hidden="true" data-slot="icon">`;
};

export function readHeroicons(dir) {
  const sets = {};
  for (const set of ICON_SETS) {
    const open = wrapper(set);
    const icons = (sets[set] = {});
    for (const file of readdirSync(join(dir, set)).filter((f) => f.endsWith(".svg")).sort()) {
      const svg = readFileSync(join(dir, set, file), "utf8").replace(/\s*\n\s*/g, "").trim();
      // A new release that draws its icons another way must not lose it here.
      if (!svg.startsWith(open) || !svg.endsWith("</svg>")) throw new Error(`heroicons/${set}/${file} is not wrapped as expected: ${svg.slice(0, 200)}`);
      icons[file.slice(0, -4)] = svg.slice(open.length, -"</svg>".length);
    }
  }
  return { version: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, sets };
}

/** One icon as an SVG file of its native size. */
export function iconSvg(data, set, name) {
  const size = set.split("/")[0];
  return `${wrapper(set).replace("<svg ", `<svg width="${size}" height="${size}" `)}${data.sets[set][name]}</svg>`;
}
