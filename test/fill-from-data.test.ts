// figma_fill_from_data: the CSV/JSON reader, the plugin op that repeats and
// fills an item, and the tool that joins them.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FILL_OPS } from "../src/plugin/fill.js";
import { notBatchable } from "../src/plugin/ops/batch.js";
import type { Bridge } from "../src/server/bridge.js";
import { csvRows, jsonRows, parseCsv, toCsv } from "../src/server/data-file.js";
import { parseMapping, registerFill } from "../src/server/tools/fill.js";
import type { BridgeError } from "../src/shared/errors.js";
import { ctx, install, node, text, uninstall, w, type FakeNode } from "./token-fakes.js";

type Any = Record<string, any>;
const fill = (params: Any) => FILL_OPS.fill_from_data!.run(ctx(params)) as Promise<Any>;
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e: BridgeError) => e);

/** clone() and insertChild as Figma has them: the copy starts on the page, and inserting moves it. */
function clonable(n: FakeNode): FakeNode {
  const copyOf = (src: FakeNode, parent: FakeNode): FakeNode => {
    const { id: _id, children, parent: _p, clone: _c, insertChild: _i, ...props } = src as unknown as Any;
    const copy = node(src.type, parent, props);
    for (const c of children as FakeNode[]) copyOf(c, copy);
    return clonable(copy);
  };
  return Object.assign(n, {
    clone: () => copyOf(n, w.page),
    insertChild(i: number, c: FakeNode) {
      if (c.parent) c.parent.children = c.parent.children.filter((x) => x !== c);
      n.children.splice(i, 0, c);
      c.parent = n;
    },
  });
}

let list: FakeNode;
let card: FakeNode;
const texts = (n: FakeNode) => n.children.filter((c) => c.type === "TEXT").map((c) => c.characters);

beforeEach(() => {
  install();
  list = clonable(node("FRAME", w.page, { name: "List", layoutMode: "VERTICAL" }));
  card = clonable(node("FRAME", list, { name: "Card", x: 0, y: 0, width: 200, height: 80 }));
  Object.assign(text("Title", card), { name: "Product Name" });
  Object.assign(text("from {{price}} each", card), { name: "Line" });
  node("FRAME", card, { name: "Sale badge", visible: true });
});
afterAll(uninstall);

describe("CSV and JSON rows", () => {
  it("quotes, line breaks in a field, a semicolon file, blank lines", () => {
    expect(parseCsv('a,b\r\n"x, ""y""","two\nlines"\r\n\r\n')).toEqual([["a", "b"], ['x, "y"', "two\nlines"]]);
    expect(csvRows("name;price\nCup;1,50\nPlate")).toEqual([{ name: "Cup", price: "1,50" }, { name: "Plate", price: "" }]);
    expect(() => parseCsv('a\n"open')).toThrow(/never closed/);
    expect(() => csvRows("a,a\n1,2")).toThrow(/two columns named "a"/);
    const rows = [["id", "text"], ["1:2", 'He said "hi", then\nleft']];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });

  it("a list, or an object with one list; anything else is refused by name", () => {
    expect(jsonRows('{"count": 1, "items": [{"a": 1}]}', "x.json")).toEqual([{ a: 1 }]);
    expect(() => jsonRows('{"a": [], "b": []}', "x.json")).toThrow(/several lists: a, b/);
    expect(() => jsonRows("[1]", "`data`")).toThrow(/list of objects/);
    expect(() => jsonRows("{", "`data`")).toThrow(/`data` is not valid JSON/);
  });
});

describe("fill_from_data — plugin op", () => {
  it("repeats the item in place and fills by layer name, {{column}} and true/false columns", async () => {
    const footer = node("FRAME", list, { name: "Footer" });
    const r = await fill({ nodeId: card.id, records: [{ product_name: "Cup", price: 24, sale_badge: "true" }, { product_name: "Plate", price: 30, sale_badge: "false" }] });
    expect(r).toMatchObject({ rows: 2, added: 1, filled: { product_name: ["Product Name"], price: ["Line"], sale_badge: ["Sale badge"] } });
    expect(r).not.toHaveProperty("unusedColumns");
    expect(list.children.map((c) => c.name)).toEqual(["Card", "Card", "Footer"]);
    expect(list.children[2]).toBe(footer);
    expect(list.children.slice(0, 2).map(texts)).toEqual([["Cup", "from 24 each"], ["Plate", "from 30 each"]]);
    expect(list.children.slice(0, 2).map((c) => c.children[2]!.visible)).toEqual([true, false]);
  });

  it("a second call updates the copies; ones beyond the data are named, not deleted", async () => {
    await fill({ nodeId: card.id, records: [{ "product name": "A" }, { "product name": "B" }, { "product name": "C" }] });
    const third = list.children[2]!;
    const r = await fill({ nodeId: card.id, records: [{ "product name": "D" }, { "product name": "E" }] });
    expect(r).toMatchObject({ rows: 2, added: 0, extra: [third.id], note: expect.stringContaining("figma_delete_nodes") });
    expect(list.children.map((c) => texts(c)[0])).toEqual(["D", "E", "C"]);
    expect((await fill({ nodeId: card.id, records: [{ "product name": "F" }, { "product name": "G" }], reuse: false })).added).toBe(1);
  });

  it("without auto-layout the copies stack, or continue the step of the last two", async () => {
    list.layoutMode = "NONE";
    await fill({ nodeId: card.id, records: [{ price: 1 }, { price: 2 }], gap: 20 });
    expect(list.children.map((c) => c.y)).toEqual([0, 100]);
    Object.assign(list.children[1]!, { x: 220, y: 0 });
    await fill({ nodeId: card.id, records: [{ "Product name": 1 }, { "Product name": 2 }, { "Product name": 3 }] });
    expect(list.children.map((c) => [c.x, c.y])).toEqual([[0, 0], [220, 0], [440, 0]]);
  });

  it("names match across case, spaces and marks, in any alphabet", async () => {
    Object.assign(text("x", card), { name: "Größe (cm)" });
    Object.assign(text("y", card), { name: "\u4fa1\u683c" });
    const r = await fill({ nodeId: card.id, records: [{ "größe_cm": 12, "\u4fa1\u683c": 900 }] });
    expect(r.filled).toEqual({ "größe_cm": ["Größe (cm)"], "\u4fa1\u683c": ["\u4fa1\u683c"] });
  });

  it("component properties win over the text layer of the same name, by their type", async () => {
    const set: Any[] = [];
    const button = node("INSTANCE", card, {
      name: "Button",
      componentProperties: { "Label#1:2": { type: "TEXT", value: "Go" }, "Icon#1:3": { type: "BOOLEAN", value: true }, Size: { type: "VARIANT", value: "S" } },
      setProperties: (v: Any) => void set.push(v),
    });
    Object.assign(text("Go", button), { name: "Label" });
    const r = await fill({ nodeId: card.id, records: [{ label: "Buy", icon: "no", size: "L", extra: 1 }] });
    expect(set).toEqual([{ "Label#1:2": "Buy", "Icon#1:3": false, Size: "L" }]);
    expect(button.children[0]!.characters).toBe("Go");
    expect(r).toMatchObject({ unusedColumns: ["extra"], layers: expect.arrayContaining(["Product Name", "Label", "Icon"]) });
    expect((await fill({ nodeId: card.id, records: [{ icon: "maybe" }] })).items[0]).toMatchObject({ ok: false, error: expect.stringContaining("Icon: ") });
  });

  it("mapping sends a column to a layer of another name; wrong names are refused with what there is", async () => {
    await fill({ nodeId: card.id, records: [{ sku: "X-1" }], mapping: { "Product Name": "sku" } });
    expect(texts(card)[0]).toBe("X-1");
    expect(await refusal(fill({ nodeId: card.id, records: [{ sku: 1 }], mapping: { Nope: "sku" } }))).toMatchObject({ hint: expect.stringContaining("Product Name"), partial: { created: [] } });
    expect(await refusal(fill({ nodeId: card.id, records: [{ sku: 1 }], mapping: { Line: "nope" } }))).toMatchObject({ hint: expect.stringContaining("sku"), partial: { created: [] } });
  });

  it("refuses before copying: no matching column, no rows, too many, a main component, a layer inside an instance", async () => {
    const comp = clonable(node("COMPONENT", list, { name: "C" }));
    const inside = clonable(node("FRAME", list, { name: "I" }));
    w.nodes.set("I1:2;3:4", Object.assign(inside, { id: "I1:2;3:4" }));
    const cases: Any[] = [
      { nodeId: card.id, records: [{ colour: "red" }] },
      { nodeId: card.id, records: [] },
      { nodeId: card.id, records: Array.from({ length: 201 }, () => ({ price: 1 })) },
      { nodeId: comp.id, records: [{ price: 1 }] },
      { nodeId: "I1:2;3:4", records: [{ price: 1 }] },
    ];
    for (const c of cases) expect(await refusal(fill(c)), JSON.stringify(c).slice(0, 60)).toMatchObject({ code: "INVALID_PARAM", partial: { created: [] } });
    expect(list.children).toHaveLength(3);
    expect(notBatchable("fill_from_data")).toMatch(/own call/);
  });

  it("a copy Figma refuses names the ones already made", async () => {
    const insert = list.insertChild as (i: number, c: FakeNode) => void;
    let n = 0;
    list.insertChild = (i: number, c: FakeNode) => {
      if (++n > 1) throw new Error("no room");
      insert(i, c);
    };
    const e = await refusal(fill({ nodeId: card.id, records: [{ price: 1 }, { price: 2 }, { price: 3 }] }));
    expect(e.message).toContain("no room");
    expect((e.partial as Any).created).toHaveLength(2);
    expect(texts(card)[1]).toBe("from {{price}} each");
  });
});

describe("figma_fill_from_data — the tool", () => {
  type Handler = (args: Any, extra: unknown) => Promise<CallToolResult>;
  const dir = mkdtempSync(join(tmpdir(), "fmcp-fill-"));
  const sent: Any[] = [];
  const tool = (): Handler => {
    let handler: Handler | undefined;
    const server = { registerTool: (_n: string, _c: unknown, h: Handler) => void (handler = h) } as unknown as McpServer;
    const bridge = { request: async (_op: string, p: Any) => (sent.push(p), { rows: 1 }), statusAsync: async () => ({ sessions: [] }), status: () => ({ sessions: [] }) } as unknown as Bridge;
    registerFill(server, bridge, { exportDir: dir, exportRoots: [] }, () => true);
    return handler!;
  };
  const extra = { signal: new AbortController().signal, sendNotification: async () => {}, _meta: {} };

  it("reads the file on the server and sends rows, never the path", async () => {
    writeFileSync(join(dir, "rows.csv"), "\uFEFFTitle,Price\nCup,24\n");
    await tool()({ nodeId: "1:2", path: "rows.csv", mapping: '{"Name":"Title"}' }, extra);
    expect(sent.pop()).toEqual({ nodeId: "1:2", records: [{ Title: "Cup", Price: "24" }], mapping: { Name: "Title" } });
  });

  it("refuses a file outside the roots, a missing one, another kind, and rows given twice or not at all", async () => {
    writeFileSync(join(dir, "rows.txt"), "a");
    for (const args of [{ path: "/etc/hosts.csv" }, { path: "none.csv" }, { path: "rows.txt" }, { path: "rows.csv", data: "[]" }, {}, { data: "[{}]", mapping: "[]" }]) {
      const r = await tool()({ nodeId: "1:2", ...args }, extra);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "INVALID_PARAM", safeToRetry: true });
    }
    expect(sent).toEqual([]);
    expect(parseMapping(undefined)).toBeUndefined();
  });
});
