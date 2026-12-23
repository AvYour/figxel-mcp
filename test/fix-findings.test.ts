// figma_fix_findings: what has exactly one token meant for it is bound, what
// has several comes back undecided, and nothing else is touched.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FIX_OPS } from "../src/plugin/fix.js";
import type { BridgeError } from "../src/shared/errors.js";
import { addStyle, alias, collection, ctx, install, node, text, uninstall, variable, w, type FakeCollection, type FakeNode } from "./token-fakes.js";

type Any = Record<string, any>;
const run = (params: Any) => FIX_OPS.fix_findings!.run(ctx(params)) as Promise<Any>;
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e: BridgeError) => e);
const rgb = (h: string) => ({ r: parseInt(h.slice(1, 3), 16) / 255, g: parseInt(h.slice(3, 5), 16) / 255, b: parseInt(h.slice(5, 7), 16) / 255 });
const solid = (h: string, more: Any = {}) => ({ type: "SOLID", color: rgb(h), ...more });
const boundTo = (paint: unknown) => (paint as Any).boundVariables?.color?.id;

let colors: FakeCollection;
let card: FakeNode;
beforeEach(() => {
  install();
  colors = collection("Color", ["Light", "Dark"]);
  card = node("FRAME", w.page, { name: "Card", fills: [], strokes: [] });
});
afterAll(uninstall);

describe("colours", () => {
  it("binds the one token meant for the use: the alias, not the primitive behind it", async () => {
    const white = variable("white", colors, "COLOR", [rgb("#ffffff"), rgb("#ffffff")]);
    const surface = variable("bg/surface", colors, "COLOR", [alias(white), rgb("#111111")]);
    const label = variable("text/on-brand", colors, "COLOR", [alias(white), alias(white)]);
    card.fills = [solid("#ffffff")];
    const t = text("Hi", card);
    t.fills = [solid("#ffffff")];
    const r = await run({ nodeId: card.id });
    expect(boundTo((card.fills as Any[])[0])).toBe(surface.id);
    expect(boundTo((t.fills as Any[])[0])).toBe(label.id);
    expect(r).toMatchObject({ fixed: 2, counts: { unbound_color: 2 }, items: [{ id: card.id, ok: true, change: 'fill #ffffff → variable "bg/surface"' }, { id: t.id }] });
    expect(w.fontsLoaded).toContain("Inter Regular");
  });

  it("several tokens are a decision, a value no token has is counted, a see-through paint is another colour", async () => {
    variable("bg/surface", colors, "COLOR", [rgb("#ffffff")]);
    variable("bg/canvas", colors, "COLOR", [rgb("#ffffff")]);
    card.fills = [solid("#ffffff"), solid("#ff0000"), solid("#ffffff", { opacity: 0.5 })];
    const r = await run({ nodeId: card.id });
    expect(r).toMatchObject({ fixed: 0, unmatched: 2, undecided: [{ id: card.id, kind: "unbound_color", options: ['variable "bg/surface"', 'variable "bg/canvas"'] }] });
    expect((card.fills as Any[]).some(boundTo)).toBe(false);
  });

  it("matches in the layer's own mode", async () => {
    const surface = variable("bg/surface", colors, "COLOR", [rgb("#ffffff"), rgb("#111111")]);
    card.fills = [solid("#111111")];
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 0, unmatched: 1 });
    card.explicitVariableModes[colors.id] = colors.modes[1]!.modeId;
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 1 });
    expect(boundTo((card.fills as Any[])[0])).toBe(surface.id);
  });

  it("scopes and names keep a token to its use", async () => {
    variable("brand", colors, "COLOR", [rgb("#0000ff")]).scopes = ["TEXT_FILL"];
    variable("border/default", colors, "COLOR", [rgb("#dddddd")]);
    card.fills = [solid("#0000ff"), solid("#dddddd")];
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 0, unmatched: 2 });
    card.strokes = [solid("#dddddd")];
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 1, items: [{ change: 'stroke #dddddd → variable "border/default"' }] });
  });

  it("a paint style stands for the variable it is built on, and is applied to a list of one paint only", async () => {
    const v = variable("brand", colors, "COLOR", [rgb("#0000ff")]);
    const s = addStyle("PAINT", { name: "Brand", paints: [solid("#0000ff", { boundVariables: { color: alias(v) } })] });
    const applied: string[] = [];
    Object.assign(card, { fills: [solid("#0000ff")], setFillStyleIdAsync: async (id: string) => void applied.push(id) });
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 1, items: [{ change: 'fill #0000ff → style "Brand"' }] });
    expect(applied).toEqual([s.id]);
  });

  it("a library variable Figma infers counts when it shows the same colour", async () => {
    const lib = variable("bg/lib", colors, "COLOR", [rgb("#abcdef")]);
    lib.remote = true;
    Object.assign(card, { fills: [solid("#abcdef")], inferredVariables: { fills: [[alias(lib)]] } });
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 1, items: [{ change: 'fill #abcdef → variable "bg/lib"' }] });
  });
});

describe("spacing, radius, text", () => {
  it("numbers bind only to a token scoped or named for them", async () => {
    const space = collection("Spacing");
    const s16 = variable("16", space, "FLOAT", [16]);
    const size = collection("Size");
    variable("icon", size, "FLOAT", [16]);
    const r8 = variable("card", size, "FLOAT", [8]);
    r8.scopes = ["CORNER_RADIUS"];
    Object.assign(card, { layoutMode: "VERTICAL", itemSpacing: 16, paddingTop: 16, paddingBottom: 16, paddingLeft: 20, paddingRight: 0, cornerRadius: 8 });
    const r = await run({ nodeId: card.id });
    expect(card.bound).toEqual({ itemSpacing: s16.id, paddingTop: s16.id, paddingBottom: s16.id, cornerRadius: r8.id });
    expect(r).toMatchObject({ fixed: 3, counts: { unbound_spacing: 2, unbound_radius: 1 }, unmatched: 1 });
    expect(r.items.map((i: Any) => i.change)).toContain('paddingTop, paddingBottom 16 → variable "16"');
  });

  it("space-between has no gap to bind, and a bound value is left", async () => {
    variable("space/16", collection("S"), "FLOAT", [16]);
    Object.assign(card, { layoutMode: "HORIZONTAL", itemSpacing: 16, primaryAxisAlignItems: "SPACE_BETWEEN", paddingTop: 16, boundVariables: { paddingTop: { id: "x" } } });
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 0 });
    expect(card.bound).toEqual({});
  });

  it("a text set exactly like one style gets it; a decoration of its own or mixed runs do not", async () => {
    addStyle("TEXT", { name: "Body", fontSize: 16 });
    const plain = text("a", card);
    const link = text("b", card);
    const mixed = text("c", card);
    Object.assign(link, { textDecoration: "UNDERLINE" });
    Object.assign(mixed, { fontSize: Symbol("mixed") });
    const applied: string[] = [];
    for (const t of [plain, link, mixed]) Object.assign(t, { textStyleId: "", fills: [], setTextStyleIdAsync: async () => void applied.push(t.id) });
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 1, items: [{ id: plain.id, kind: "unstyled_text", change: 'text → style "Body"' }], unmatched: 1 });
    expect(applied).toEqual([plain.id]);
    addStyle("TEXT", { name: "Body copy", fontSize: 16 });
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 0, undecided: [{ options: ['style "Body"', 'style "Body copy"'] }] });
  });

  it("a text past its column fills it and wraps, only where the column has a width of its own", async () => {
    Object.assign(card, { layoutMode: "VERTICAL", layoutSizingHorizontal: "FIXED", absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 80 } });
    const t = Object.assign(text("A long line", card), { textAutoResize: "WIDTH_AND_HEIGHT", absoluteBoundingBox: { x: 16, y: 16, width: 320, height: 24 }, textStyleId: "S:1", fills: [] });
    card.layoutSizingHorizontal = "HUG";
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 0 });
    card.layoutSizingHorizontal = "FIXED";
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 1, items: [{ kind: "text_overflow", change: expect.stringContaining("136 px right") }] });
    expect([t.layoutSizingHorizontal, t.textAutoResize]).toEqual(["FILL", "HEIGHT"]);
  });
});

describe("the scope", () => {
  beforeEach(() => void variable("bg/surface", colors, "COLOR", [rgb("#ffffff")]));

  it("leaves instances, what is inside them, and hidden layers", async () => {
    const inst = node("INSTANCE", card, { fills: [solid("#ffffff")] });
    const inner = node("FRAME", inst, { fills: [solid("#ffffff")] });
    const hidden = node("FRAME", card, { fills: [solid("#ffffff")], visible: false });
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 0 });
    expect(await run({ nodeId: inner.id })).toMatchObject({ fixed: 0 });
    expect([inst, inner, hidden].some((n) => boundTo((n.fills as Any[])[0]))).toBe(false);
  });

  it("dryRun changes nothing; kinds narrows; a frame named twice is fixed once; touched names what changed", async () => {
    card.fills = [solid("#ffffff")];
    expect(await run({ nodeId: card.id, dryRun: true })).toMatchObject({ dryRun: true, fixed: 1 });
    expect(boundTo((card.fills as Any[])[0])).toBeUndefined();
    expect(await run({ nodeId: card.id, kinds: ["unbound_radius"] })).toMatchObject({ fixed: 0 });
    const touched: string[] = [];
    const r = (await FIX_OPS.fix_findings!.run({ ...ctx({ nodeIds: [card.id, card.id] }), touched: (ids: Iterable<string>) => void touched.push(...ids) } as never)) as Any;
    expect(r).toMatchObject({ checked: 1, fixed: 1 });
    expect(touched).toEqual([card.id]);
  });

  it("one failure is named and the rest goes on", async () => {
    const vector = node("VECTOR", card, { fills: Object.freeze([solid("#ffffff")]) });
    Object.defineProperty(vector, "fills", { get: () => [solid("#ffffff")], set: () => { throw new Error("read-only"); } });
    card.fills = [solid("#ffffff")];
    expect(await run({ nodeId: card.id })).toMatchObject({ fixed: 1, failed: [{ id: vector.id, kind: "unbound_color", error: "read-only" }] });
  });

  it("refuses with nothing selected, both ids, and an unknown kind, before anything changes", async () => {
    for (const p of [{}, { nodeId: card.id, nodeIds: [card.id] }, { nodeId: card.id, kinds: ["low_contrast"] }]) {
      expect(await refusal(run(p)), JSON.stringify(p)).toMatchObject({ code: "INVALID_PARAM", partial: { created: [] } });
    }
  });
});
