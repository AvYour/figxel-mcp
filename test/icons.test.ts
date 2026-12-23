// figma_search_icons and figma_insert_icon: Heroicons by name, one component
// per icon, an instance wherever it is used.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ICON_SETS, iconSvg } from "../tools/heroicons.mjs";
import type { OpContext } from "../src/plugin/ops/index.js";
import { PLUGIN_OPS } from "../src/plugin/ops/index.js";
import { heroicons, searchIcons, setsOf, SYNONYMS } from "../src/server/heroicons.js";
import { iconFor } from "../src/server/tools/icons.js";
import { FakeContainer } from "./editor-fakes.js";
import { WFrame, WriteFigma } from "./write-fakes.js";

const names = (query: string, set?: Parameters<typeof searchIcons>[1]) => searchIcons(query, set).map((h) => h.name);

describe("figma_search_icons", () => {
  it("finds by name and by meaning, the plainest icon first", () => {
    expect(names("bell")[0]).toBe("bell");
    expect(names("trash")[0]).toBe("trash");
    expect(names("search")[0]).toBe("magnifying-glass");
    expect(names("Log out")[0]).toBe("arrow-right-start-on-rectangle");
    expect(names("shopping cart")[0]).toBe("shopping-cart");
    expect(names("settings")[0]).toBe("cog-6-tooth");
    expect(names("chev").slice(0, 4)).toContain("chevron-down");
    expect(names("zzzz")).toEqual([]);
    expect(names("!?")).toEqual([]);
    expect(names("constructor")).toEqual([]);
  });

  it("every synonym names icons that exist", () => {
    const wrong = Object.entries(SYNONYMS).flatMap(([word, to]) => to.filter((n) => !setsOf(n).length).map((n) => `${word} → ${n}`));
    expect(wrong).toEqual([]);
  });

  it("says which sets have an icon, and leaves out those a wanted set lacks", () => {
    expect(searchIcons("bell")[0]).toEqual({ name: "bell", sets: [...ICON_SETS] });
    const only24 = Object.keys(heroicons().sets["24/outline"]).find((n) => !setsOf(n).includes("16/solid"))!;
    expect(names(only24)[0]).toBe(only24);
    expect(names(only24, "16/solid")).not.toContain(only24);
    expect(() => iconFor(only24, "16/solid")).toThrow(/has ".+" in 24\/outline.*, not in 16\/solid/);
  });
});

describe("the drawings", () => {
  it("are the package's own files at their native size", () => {
    for (const set of ICON_SETS) {
      const size = set.split("/")[0]!;
      const file = readFileSync(new URL(`../node_modules/heroicons/${set}/bell.svg`, import.meta.url), "utf8");
      const svg = iconSvg(heroicons(), set, "bell");
      expect(svg).toMatch(new RegExp(`^<svg width="${size}" height="${size}" .*viewBox="0 0 ${size} ${size}"`));
      expect(svg.replace(` width="${size}" height="${size}"`, "")).toBe(file.replace(/\s*\n\s*/g, ""));
    }
  });

  it("an unknown name is refused with the nearest ones; spelling with spaces or capitals is taken", () => {
    expect(iconFor("Magnifying Glass", "24/outline").name).toBe("magnifying-glass");
    expect(() => iconFor("search", "24/outline")).toThrow(expect.objectContaining({ code: "INVALID_PARAM", hint: expect.stringMatching(/^Nearest: magnifying-glass/) }));
    expect(() => iconFor("constructor", "24/outline")).toThrow(/no icon named/);
  });

  it("travel in the package with their licence", () => {
    expect(readFileSync(new URL("../dist/THIRD_PARTY_NOTICES.md", import.meta.url), "utf8")).toMatch(/^\| heroicons \| 2\.2\.0 \| MIT \|$/m);
  });
});

describe("figma_insert_icon in the plugin", () => {
  type Any = Record<string, any>;
  let figma: WriteFigma & Any;
  let data: Record<string, string>;
  let drawn: string[];
  const before = (globalThis as Any).figma;

  const insert = (params: Any = {}) => {
    const set = params.set ?? "24/outline";
    return PLUGIN_OPS.insert_icon!.run({
      params: { set, version: "2.2.0", ...iconFor(params.name ?? "bell", set), ...params },
      progress() {}, scheduler: { yield: async () => {}, now: () => 0 },
    } as unknown as OpContext) as Promise<Any>;
  };
  const page = (name: string) => figma.root.children.find((p: Any) => p.name === name) as Any | undefined;
  const everything = () => {
    const walk = (n: Any): number => 1 + (n.children ?? []).reduce((sum: number, c: Any) => sum + walk(c), 0);
    return walk(figma.root);
  };

  beforeEach(() => {
    figma = new WriteFigma() as WriteFigma & Any;
    data = {};
    drawn = [];
    Object.assign(figma.root, { getPluginData: (k: string) => data[k] ?? "", setPluginData: (k: string, v: string) => void (data[k] = v) });
    figma.createPage = () => {
      const p = new FakeContainer("PAGE", "Page", figma);
      figma.root.appendChild(p);
      return p;
    };
    /** Its white fill is the wrapper's own: a colour for the icon must not reach it. */
    const holder = (type: string, parent: Any): Any => {
      const node = new WFrame(type, figma);
      parent.appendChild(node);
      return node;
    };
    const svg = figma.createNodeFromSvg.bind(figma);
    figma.createNodeFromSvg = (s: string) => {
      drawn.push(s);
      const frame = svg(s);
      Object.assign(frame.children[0]!, { fills: [], strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }] });
      return frame;
    };
    figma.createComponentFromNode = (node: Any) => {
      const component = holder("COMPONENT", node.parent);
      for (const c of [...node.children]) component.appendChild(c);
      node.remove();
      component.createInstance = () => {
        const instance = holder("INSTANCE", figma.currentPage);
        instance.mainComponent = component;
        instance.appendChild(Object.assign(figma.createRectangle(), { fills: [], strokes: component.children[0].strokes }));
        return instance;
      };
      return component;
    };
    (globalThis as Any).figma = figma;
  });
  afterEach(() => {
    (globalThis as Any).figma = before;
  });

  it("the first use makes a component on an Icons page; the next one is only an instance", async () => {
    const host = figma.frame();
    const first = await insert({ parentId: host.id });
    const shelf = page("Icons")!.children[0];
    expect(shelf).toMatchObject({ name: "Heroicons", layoutMode: "HORIZONTAL", layoutWrap: "WRAP" });
    expect(shelf.children.map((c: Any) => [c.type, c.name])).toEqual([["COMPONENT", "Heroicons / 24 outline / bell"]]);
    expect(first).toMatchObject({ type: "INSTANCE", name: "Icon / bell", icon: "bell", componentId: shelf.children[0].id });
    expect(first.created.map((c: Any) => c.type)).toEqual(["PAGE", "FRAME", "COMPONENT", "INSTANCE"]);

    const second = await insert({ parentId: host.id });
    expect(second.componentId).toBe(first.componentId);
    expect(second).not.toHaveProperty("created");
    expect(drawn).toHaveLength(1);
    expect(host.children.map((c) => c.id)).toEqual([first.id, second.id]);

    const solid = await insert({ parentId: host.id, set: "24/solid" });
    expect(solid.created.map((c: Any) => c.type)).toEqual(["COMPONENT", "INSTANCE"]);
    expect(shelf.children).toHaveLength(2);
  });

  it("uses the file's own Icons page, and draws a deleted component anew", async () => {
    const own = figma.createPage() as Any;
    own.name = "icons";
    const first = await insert();
    expect(page("Icons")).toBeUndefined();
    expect(own.children[0].name).toBe("Heroicons");
    own.children[0].children[0].remove();
    const again = await insert();
    expect(again.componentId).not.toBe(first.componentId);
    expect(own.children[0].children.map((c: Any) => c.id)).toEqual([again.componentId]);
  });

  it("without a page to be had, the components stand beside the work", async () => {
    figma.createPage = () => {
      throw new Error("The Starter plan only comes with 3 pages.");
    };
    const r = await insert();
    expect(r.created.map((c: Any) => c.type)).toEqual(["FRAME", "COMPONENT", "INSTANCE"]);
    expect(figma.currentPage.children.map((c) => c.name)).toContain("Heroicons");
  });

  it("the colour lands on the instance, the component keeps its own; `index` puts it before the label", async () => {
    const host = figma.frame();
    const label = figma.frame(host);
    const r = await insert({ parentId: host.id, index: 0, color: "#ff0000" });
    expect(host.children.map((c) => c.id)).toEqual([r.id, label.id]);
    const instance = host.children[0] as Any;
    expect(r.vectorIds).toEqual([instance.children[0].id]);
    expect(instance.children[0].strokes[0].color).toEqual({ r: 1, g: 0, b: 0 });
    expect(instance.children[0].fills).toEqual([]);
    expect(instance.fills).toEqual([{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }]);
    expect(page("Icons")!.children[0].children[0].children[0].strokes[0].color).toEqual({ r: 0, g: 0, b: 0 });
  });

  it("refused before anything exists: two colours, a parent that is not there, a place past the end, no components", async () => {
    const count = everything();
    const refused = { partial: { created: [] } };
    await expect(insert({ color: "#000000", colorVariable: "color/icon" })).rejects.toMatchObject({ code: "INVALID_PARAM", ...refused });
    await expect(insert({ parentId: "99:99" })).rejects.toMatchObject({ code: "NODE_NOT_FOUND", ...refused });
    await expect(insert({ parentId: figma.currentPage.id, index: 9 })).rejects.toMatchObject({ code: "INVALID_PARAM", ...refused });
    figma.createComponentFromNode = undefined;
    await expect(insert()).rejects.toMatchObject({ code: "UNSUPPORTED", ...refused });
    expect(everything()).toBe(count);
  });

  it("when Figma refuses half-way, everything the call made is gone", async () => {
    const count = everything();
    const host = figma.frame() as Any;
    host.appendChild = () => {
      throw new Error("Cannot move node. New parent is an internal, readonly-only node");
    };
    await expect(insert({ parentId: host.id })).rejects.toMatchObject({ message: expect.stringMatching(/readonly/), partial: { created: [] } });
    expect(page("Icons")).toBeUndefined();
    expect(everything()).toBe(count + 1);
    expect(data).toEqual({});
  });
});
