// figma_search_nodes { uses } and figma_replace_usages: where a variable or a
// style is used, and what a swap may and may not write.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { READ_OPS } from "../src/plugin/ops/read.js";
import { USAGE_OPS } from "../src/plugin/usages.js";
import type { BridgeError } from "../src/shared/errors.js";
import { addStyle, alias, collection, ctx, install, node, uninstall, variable, w, type FakeCollection, type FakeNode, type FakeVariable } from "./token-fakes.js";

type Any = Record<string, any>;
const MIXED = Symbol("mixed");
const replace = (params: Any) => USAGE_OPS.replace_usages!.run(ctx(params)) as Promise<Any>;
const search = (params: Any) => READ_OPS.search_nodes!.run(ctx(params)) as Promise<Any>;
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e: BridgeError) => e);
const solid = (v?: { id: string }) => ({ type: "SOLID", color: { r: 0, g: 0, b: 0 }, opacity: 1, ...(v ? { boundVariables: { color: alias(v) } } : {}) });
const black = { r: 0, g: 0, b: 0 };

let colors: FakeCollection;
let old: FakeVariable;
let next: FakeVariable;

/** A layer with an id of its own choosing, as the layers of an instance have. */
function layer(type: string, parent: FakeNode, props: Any): FakeNode {
  const n = node(type, parent, props);
  if (props.id) {
    for (const [k, v] of w.nodes) if (v === n) w.nodes.delete(k);
    w.nodes.set(props.id, n);
  }
  return n;
}

beforeEach(() => {
  install();
  colors = collection("Colors", ["Light", "Dark"]);
  old = variable("brand-old", colors, "COLOR", [black, black]);
  next = variable("brand", colors, "COLOR", [black, black]);
});
afterAll(uninstall);

describe("figma_search_nodes { uses }", () => {
  it("lists each layer with the fields that hold the token, and what is built on it", async () => {
    const card = node("FRAME", w.page, { name: "Card", fills: [solid(old)], strokes: [solid()], boundVariables: { fills: [alias(old)], paddingTop: alias({ id: "VariableID:other" }) } });
    node("FRAME", card, { name: "Plain", fills: [solid()] });
    const glow = node("RECTANGLE", card, { name: "Glow", fills: [{ type: "GRADIENT_LINEAR", gradientStops: [{ position: 0 }, { position: 1, boundVariables: { color: alias(old) } }] }] });
    variable("button/bg", colors, "COLOR", [alias(old), black]);
    addStyle("PAINT", { name: "Brand", paints: [solid(old)] });
    const r = await search({ uses: "brand-old" });
    expect(r.uses).toEqual({ kind: "variable", id: old.id, name: "brand-old", type: "COLOR" });
    expect(r.nodes.map((n: Any) => [n.id, n.fields])).toEqual([[card.id, ["fills"]], [glow.id, ["fills"]]]);
    expect(r).toMatchObject({ aliasedBy: ["button/bg"], usedByStyles: ["Brand"] });
    // It narrows with the other filters.
    expect((await search({ uses: old.id, type: "FRAME" })).nodes).toHaveLength(1);
  });

  it("finds a style, on some characters of a text too", async () => {
    const s = addStyle("TEXT", { name: "Body" });
    const whole = node("TEXT", w.page, { textStyleId: s.id });
    const part = node("TEXT", w.page, { textStyleId: MIXED, getStyledTextSegments: () => [{ start: 0, end: 2, textStyleId: "" }, { start: 2, end: 5, textStyleId: s.id }] });
    expect((await search({ uses: "Body" })).nodes.map((n: Any) => [n.id, n.fields])).toEqual([[whole.id, ["textStyleId"]], [part.id, ["textStyleId"]]]);
  });

  it("an unknown name says where to look; a shared one lists the ids", async () => {
    expect(await refusal(search({ uses: "nope" }))).toMatchObject({ code: "INVALID_PARAM", hint: expect.stringContaining("figma_get_variable_defs") });
    const s = addStyle("PAINT", { name: "brand" });
    const e = await refusal(search({ uses: "brand" }));
    expect(e.hint).toContain(next.id);
    expect(e.hint).toContain(s.id);
  });
});

describe("figma_replace_usages", () => {
  it("rebinds every field: paints keep the rest of the paint, effects and node fields too", async () => {
    const space = collection("Space");
    const a = variable("space/a", space, "FLOAT", [8]);
    const b = variable("space/b", space, "FLOAT", [8]);
    const box = node("FRAME", w.page, {
      fills: [solid(), { ...solid(old), opacity: 0.5 }],
      effects: [{ type: "DROP_SHADOW", radius: 8, boundVariables: { color: alias(old) } }],
      boundVariables: { paddingTop: alias(a) },
    });
    const r = await replace({ from: "brand-old", to: "brand" });
    expect(r).toMatchObject({ replacedIn: 1, items: [{ id: box.id, ok: true, fields: ["fills", "effects"] }] });
    expect(r).not.toHaveProperty("stillUsing");
    expect((box.fills as Any[])[0]).toEqual(solid());
    expect((box.fills as Any[])[1]).toEqual({ ...solid(next), opacity: 0.5 });
    expect((box.effects as Any[])[0]!.boundVariables).toEqual({ color: alias(next) });
    await replace({ from: "space/a", to: "space/b" });
    expect(box.bound).toEqual({ paddingTop: b.id });
  });

  it("a text's runs: only the characters that hold the token change", async () => {
    const calls: Any[] = [];
    node("TEXT", w.page, {
      fills: MIXED,
      boundVariables: { fontSize: [alias(old), alias(next)] },
      getStyledTextSegments: ([f]: string[]) =>
        f === "fills" ? [{ start: 0, end: 3, fills: [solid()] }, { start: 3, end: 6, fills: [solid(old)] }]
          : [{ start: 0, end: 4, boundVariables: { fontSize: alias(old) } }, { start: 4, end: 6, boundVariables: { fontSize: alias(next) } }],
      setRangeFills: (a: number, b: number, p: Any[]) => calls.push(["fills", a, b, p[0]!.boundVariables.color.id]),
      setRangeBoundVariable: (a: number, b: number, f: string, v: Any) => calls.push([f, a, b, v.id]),
    });
    await replace({ from: old.id, to: next.id });
    expect(calls).toEqual([["fontSize", 0, 4, next.id], ["fills", 3, 6, next.id]]);
  });

  it("inside an instance: an inherited value is left to follow, an override is written, a library's is reported", async () => {
    const main = layer("COMPONENT", w.page, { id: "5:1", fills: [solid(old)] });
    layer("RECTANGLE", main, { id: "5:2", fills: [solid(old)] });
    layer("RECTANGLE", main, { id: "5:3", fills: [solid()] });
    const inst = layer("INSTANCE", w.page, { id: "6:1", fills: [solid(old)], getMainComponentAsync: async () => main });
    const inherited = layer("RECTANGLE", inst, { id: "I6:1;5:2", fills: [solid(old)] });
    const override = layer("RECTANGLE", inst, { id: "I6:1;5:3", fills: [solid(old)] });
    const far = layer("INSTANCE", w.page, { id: "7:1", fills: [solid(old)], getMainComponentAsync: async () => ({ id: "9:9", name: "Lib", type: "COMPONENT", remote: true }) });
    const r = await replace({ from: "brand-old", to: "brand" });
    expect(r.items.map((i: Any) => i.id)).toEqual(["5:1", "5:2", override.id]);
    expect(r).toMatchObject({ replacedIn: 3, followingTheirComponent: 2, stillUsing: { inLibraryInstances: 1 } });
    // Written only where the token was set: the others keep following their component.
    expect((override.fills as Any[])[0]!).toEqual(solid(next));
    for (const n of [inst, inherited, far]) expect((n.fills as Any[])[0]).toEqual(solid(old));
  });

  it("an instance whose main component is out of the scope is reported, not overridden", async () => {
    const main = layer("COMPONENT", w.page, { id: "5:1", fills: [solid(old)] });
    const box = node("FRAME", w.page, { fills: [solid(old)] });
    const inst = layer("INSTANCE", box, { id: "6:1", fills: [solid(old)], getMainComponentAsync: async () => main });
    const r = await replace({ from: "brand-old", to: "brand", nodeId: box.id });
    expect(r).toMatchObject({ scope: "subtree", replacedIn: 1, stillUsing: { followComponentsOutsideScope: 1 } });
    expect((inst.fills as Any[])[0]).toEqual(solid(old));
    expect((main.fills as Any[])[0]).toEqual(solid(old));
  });

  it("tokens built on it move with the whole document, and never into a circle", async () => {
    const button = variable("button/bg", colors, "COLOR", [alias(old), black]);
    const soft = variable("soft", colors, "COLOR", [{ color: alias(old), opacity: 40 }, black]);
    next.valuesByMode[colors.modes[0]!.modeId] = alias(button); // brand takes its value from button/bg
    const paint = addStyle("PAINT", { name: "Brand", paints: [solid(old)] });
    const text = addStyle("TEXT", { name: "T", boundVariables: { fontSize: alias(old) } });
    const page = await replace({ from: "brand-old", to: "brand" });
    expect(page.stillUsing).toEqual({ tokens: ["button/bg", "soft", "Brand", "T"] });
    const r = await replace({ from: "brand-old", to: "brand", scope: "document" });
    expect(r.tokens.map((t: Any) => [t.name, t.ok])).toEqual([["button/bg", false], ["soft", true], ["Brand", true], ["T", true]]);
    expect(r.tokens[0].error).toContain("takes its own value from it");
    expect(r.stillUsing).toEqual({ tokens: ["button/bg"] });
    expect(soft.valuesByMode[colors.modes[0]!.modeId]).toEqual({ color: alias(next), opacity: 40 });
    expect(paint.paints).toEqual([solid(next)]);
    expect(text.boundVariables).toEqual({ fontSize: alias(next) });
    expect(button.valuesByMode[colors.modes[0]!.modeId]).toEqual(alias(old));
  });

  it("styles: the slot decides the setter, and a text's runs are set by range", async () => {
    const from = addStyle("PAINT", { name: "Old" });
    const to = addStyle("PAINT", { name: "New" });
    const calls: Any[] = [];
    const setters = Object.fromEntries(["setFillStyleIdAsync", "setStrokeStyleIdAsync"].map((f) => [f, async (id: string) => void calls.push([f, id])]));
    node("FRAME", w.page, { fillStyleId: from.id, strokeStyleId: from.id, ...setters });
    node("TEXT", w.page, {
      fillStyleId: MIXED,
      getStyledTextSegments: () => [{ start: 0, end: 2, fillStyleId: from.id }, { start: 2, end: 4, fillStyleId: "" }],
      setRangeFillStyleIdAsync: async (a: number, b: number, id: string) => void calls.push(["range", a, b, id]),
    });
    expect(await replace({ from: "Old", to: "New" })).toMatchObject({ replacedIn: 2 });
    expect(calls).toEqual([["setFillStyleIdAsync", to.id], ["setStrokeStyleIdAsync", to.id], ["range", 0, 2, to.id]]);
  });

  it("dryRun returns the same plan and writes nothing", async () => {
    const box = node("FRAME", w.page, { fills: [solid(old)] });
    const button = variable("button/bg", colors, "COLOR", [alias(old), black]);
    const plan = await replace({ from: "brand-old", to: "brand", scope: "document", dryRun: true });
    expect(plan).toMatchObject({ dryRun: true, replacedIn: 1, tokens: [{ name: "button/bg", ok: true }] });
    expect((box.fills as Any[])[0]).toEqual(solid(old));
    expect(button.valuesByMode[colors.modes[0]!.modeId]).toEqual(alias(old));
    const { dryRun: _, ...rest } = plan;
    expect(await replace({ from: "brand-old", to: "brand", scope: "document" })).toEqual(rest);
  });

  it("one layer that refuses does not stop the others, and counts as still using it", async () => {
    const locked = node("FRAME", w.page, {});
    Object.defineProperty(locked, "fills", { get: () => [solid(old)], set: () => { throw new Error("read-only"); } });
    node("FRAME", w.page, { fills: [solid(old)] });
    const r = await replace({ from: "brand-old", to: "brand" });
    expect(r).toMatchObject({ replacedIn: 1, stillUsing: { failed: 1 } });
    expect(r.items[0]).toMatchObject({ id: locked.id, ok: false, error: "fills: read-only" });
  });

  it("refuses the same token, two kinds and two types, before anything changes", async () => {
    const size = variable("size", colors, "FLOAT", [1, 1]);
    addStyle("PAINT", { name: "Paint" });
    for (const to of ["brand-old", size.id, "Paint", "missing"]) {
      expect(await refusal(replace({ from: "brand-old", to })), to).toMatchObject({ partial: { created: [] } });
    }
    expect(await refusal(replace({ from: "brand-old", to: "brand", scope: "selection" }))).toMatchObject({ code: "INVALID_PARAM", partial: { created: [] } });
  });
});
