// Texts as a file: figma_scan_text_nodes { saveTo } writes it, and
// figma_import_texts brings the edited or translated one back.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { notBatchable } from "../src/plugin/ops/batch.js";
import { TEXTS_OPS } from "../src/plugin/texts.js";
import type { Bridge } from "../src/server/bridge.js";
import { csvRows, parseCsv, toCsv } from "../src/server/data-file.js";
import { registerRead } from "../src/server/tools/read.js";
import { importRows, registerTexts, textRows } from "../src/server/tools/texts.js";
import type { BridgeError } from "../src/shared/errors.js";
import { ctx, install, node, text, uninstall, w, type FakeNode } from "./token-fakes.js";

type Any = Record<string, any>;
const run = (params: Any) => TEXTS_OPS.import_texts!.run(ctx(params)) as Promise<Any>;
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e: BridgeError) => e);

let screen: FakeNode;
let title: FakeNode;
let button: FakeNode;
beforeEach(() => {
  install();
  screen = node("FRAME", w.page, { name: "Checkout" });
  title = text("Your cart", screen);
  button = text("Pay now", node("FRAME", screen, { name: "Button" }));
});
afterAll(uninstall);

describe("import_texts — plugin op", () => {
  it("writes what differs, skips blanks and leaves the rest", async () => {
    const r = await run({ texts: [{ id: title.id, text: "Warenkorb" }, { id: button.id, text: "Pay now" }, { id: title.id, text: "  " }] });
    expect(r).toMatchObject({ changed: 1, unchanged: 1, blank: 1, items: [{ id: title.id, ok: true, from: "Your cart", to: "Warenkorb" }] });
    expect([title.characters, button.characters]).toEqual(["Warenkorb", "Pay now"]);
    expect(r).not.toHaveProperty("conflicts");
  });

  it("a text changed in Figma since the export is a conflict, unless overwrite", async () => {
    title.characters = "Your basket";
    const texts = [{ id: title.id, text: "Warenkorb", original: "Your cart" }, { id: button.id, text: "Bezahlen", original: "Pay now" }];
    const r = await run({ texts });
    expect(r).toMatchObject({ changed: 1, conflicts: [{ id: title.id, inFigma: "Your basket", inFile: "Warenkorb" }], conflictsNote: expect.stringContaining("overwrite") });
    expect([title.characters, button.characters]).toEqual(["Your basket", "Bezahlen"]);
    await run({ texts, overwrite: true });
    expect(title.characters).toBe("Warenkorb");
  });

  it("dryRun lists the changes and makes none", async () => {
    expect(await run({ texts: [{ id: title.id, text: "X" }], dryRun: true })).toMatchObject({ dryRun: true, changed: 1 });
    expect(title.characters).toBe("Your cart");
  });

  it("fromId and intoId put the texts at the same places in the copy", async () => {
    const copy = node("FRAME", w.page, { name: "Checkout (de)" });
    const title2 = text("Your cart", copy);
    const button2 = text("Pay now", node("FRAME", copy, { name: "Button" }));
    const stray = text("Elsewhere");
    const r = await run({ fromId: screen.id, intoId: copy.id, texts: [{ id: title.id, text: "Warenkorb" }, { id: button.id, text: "Bezahlen" }, { id: stray.id, text: "Z" }] });
    expect([title2.characters, button2.characters]).toEqual(["Warenkorb", "Bezahlen"]);
    expect([title.characters, button.characters, stray.characters]).toEqual(["Your cart", "Pay now", "Elsewhere"]);
    expect(r).toMatchObject({ changed: 2, items: [{ id: title2.id }, { id: button2.id }], failed: [{ id: stray.id, error: expect.stringContaining("not inside") }] });
    button2.parent!.children = [];
    expect((await run({ fromId: screen.id, intoId: copy.id, texts: [{ id: button.id, text: "B" }] })).failed[0].error).toContain("no TEXT at its place");
  });

  it("table cells by either form, and what no longer holds a text is named", async () => {
    const cells = [["a", "b"]].map((r) => r.map((characters) => ({ text: { characters, fontName: { family: "Inter", style: "Regular" }, getRangeAllFontNames: () => [{ family: "Inter", style: "Regular" }] } })));
    const table = node("TABLE", w.page, { numRows: 1, numColumns: 2, cellAt: (r: number, c: number) => cells[r]![c] });
    const r = await run({
      texts: [
        { id: table.id, cell: "r0c0", text: "A" }, { id: table.id, cell: "0,1", text: "B" }, { id: table.id, cell: "r4c0", text: "C" },
        { id: table.id, text: "D" }, { id: screen.id, text: "E" }, { id: "9999:1", text: "F" },
      ],
    });
    expect(cells[0]!.map((c) => c.text.characters)).toEqual(["A", "B"]);
    expect(r.failed.map((f: Any) => f.error)).toEqual([
      expect.stringContaining("no cell 4,0"), expect.stringContaining("needs its `cell`"), expect.stringContaining("FRAME"), "it no longer exists",
    ]);
  });

  it("a text of several styles says it was flattened", async () => {
    title.fontSize = Symbol("mixed");
    const r = await run({ texts: [{ id: title.id, text: "Warenkorb" }] });
    expect(r).toMatchObject({ items: [{ flattened: true }], flattenedNote: expect.stringContaining("figma_set_text_range") });
  });

  it("refuses an empty list, and one of fromId and intoId alone; not a batch step", async () => {
    for (const p of [{ texts: [] }, { texts: [{ id: title.id, text: "x" }], fromId: screen.id }]) {
      expect(await refusal(run(p))).toMatchObject({ code: "INVALID_PARAM", partial: { created: [] } });
    }
    expect(title.characters).toBe("Your cart");
    expect(notBatchable("import_texts")).toMatch(/own call/);
  });
});

describe("the file", () => {
  it("ids and cells are written so a spreadsheet keeps them, and read back", () => {
    const rows = textRows([
      { id: "12:3", name: "Title", type: "TEXT", characters: 'Say "hi",\nthen go' },
      { id: "12:4", name: "Empty", type: "TEXT", characters: " " },
      { id: "12:5", name: "Table", type: "TABLE", characters: "B1", cell: { row: 0, column: 1 } },
    ]);
    expect(rows).toEqual([
      { id: "#12:3", cell: "", layer: "Title", text: 'Say "hi",\nthen go' },
      { id: "#12:5", cell: "r0c1", layer: "Table", text: "B1" },
    ]);
    const names = Object.keys(rows[0]!);
    const back = csvRows(toCsv([names, ...rows.map((r) => names.map((n) => r[n]!))]));
    expect(importRows(back, undefined)).toEqual([{ id: "12:3", text: 'Say "hi",\nthen go' }, { id: "12:5", cell: "r0c1", text: "B1" }]);
    expect(parseCsv("a;b\n1;2")).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("another column is the new text and `text` the original; line breaks become \\n", () => {
    expect(importRows([{ id: "#1:2", text: "a\r\nb", de: "x\r\ny" }, { id: "", text: "note", de: "" }], "de")).toEqual([{ id: "1:2", text: "x\ny", original: "a\nb" }]);
    expect(() => importRows([{ id: "1:2", text: "a" }], "fr")).toThrow(/no column "fr"/);
    expect(() => importRows([{ text: "a" }], undefined)).toThrow(/no `id` column/);
  });
});

describe("the tools", () => {
  type Handler = (args: Any, extra: unknown) => Promise<CallToolResult>;
  const dir = mkdtempSync(join(tmpdir(), "fmcp-texts-"));
  const sent: Array<{ op: string; params: Any }> = [];
  const page = (from: number, count: number, nextCursor?: string) => ({
    scope: { id: "1:1", name: "Checkout" },
    nodes: Array.from({ length: count }, (_, i) => ({ id: `1:${from + i}`, name: "T", type: "TEXT", characters: `text ${from + i}` })),
    ...(nextCursor ? { nextCursor } : {}),
  });
  const tools = new Map<string, Handler>();
  const server = { registerTool: (n: string, _c: unknown, h: Handler) => void tools.set(n, h) } as unknown as McpServer;
  const bridge = {
    request: async (op: string, params: Any) => {
      sent.push({ op, params });
      return op === "scan_text_nodes" ? (params.cursor ? page(4, 1) : page(2, 2, "next")) : { changed: 1 };
    },
    statusAsync: async () => ({ sessions: [] }),
    status: () => ({ sessions: [] }),
  } as unknown as Bridge;
  const roots = { exportDir: dir, exportRoots: [] };
  registerRead(server, bridge, () => true, undefined, roots);
  registerTexts(server, bridge, roots, () => true);
  const call = (name: string, args: Any) => tools.get(name)!(args, { signal: new AbortController().signal, sendNotification: async () => {}, _meta: {} });
  beforeEach(() => void sent.splice(0));

  it("saveTo writes every page of the scan, and refuses to replace a file unless told", async () => {
    const r = await call("figma_scan_text_nodes", { nodeId: "1-1", saveTo: "copy.csv" });
    expect(r.structuredContent).toMatchObject({ path: expect.stringMatching(/copy\.csv$/), texts: 3, columns: ["id", "layer", "text"], scope: { id: "1:1" } });
    expect(sent.map((s) => s.params)).toEqual([{ nodeId: "1:1", limit: 5000 }, { nodeId: "1:1", limit: 5000, cursor: "next" }]);
    expect(readFileSync(join(dir, "copy.csv"), "utf8")).toBe("\uFEFFid,layer,text\r\n#1:2,T,text 2\r\n#1:3,T,text 3\r\n#1:4,T,text 4\r\n");
    const again = await call("figma_scan_text_nodes", { saveTo: "copy.csv" });
    expect(again.structuredContent).toMatchObject({ code: "INVALID_PARAM", hint: expect.stringContaining("overwrite") });
    expect((await call("figma_scan_text_nodes", { saveTo: "copy.csv", overwrite: true })).isError).toBeFalsy();
    await call("figma_scan_text_nodes", { saveTo: "copy.json" });
    expect(JSON.parse(readFileSync(join(dir, "copy.json"), "utf8"))[0]).toEqual({ id: "#1:2", layer: "T", text: "text 2" });
  });

  it("saveTo refuses another kind of file, a path outside the roots and a cursor before Figma is asked", async () => {
    for (const args of [{ saveTo: "copy.xlsx" }, { saveTo: "/etc/copy.csv" }, { saveTo: "x.csv", cursor: "c" }]) {
      expect((await call("figma_scan_text_nodes", args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(sent).toEqual([]);
    expect(existsSync(join(dir, "x.csv"))).toBe(false);
    await call("figma_scan_text_nodes", { limit: 3 });
    expect(sent).toEqual([{ op: "scan_text_nodes", params: { limit: 3 } }]);
  });

  it("the import reads the file here and sends its texts, links as ids", async () => {
    writeFileSync(join(dir, "de.csv"), "\uFEFFid;layer;text;de\r\n#1:2;T;Pay;Zahlen\r\n");
    await call("figma_import_texts", { path: "de.csv", column: "de", fromId: "1-1", intoId: "https://www.figma.com/design/abc/Shop?node-id=7-8" });
    expect(sent).toEqual([{ op: "import_texts", params: { fromId: "1:1", intoId: "7:8", texts: [{ id: "1:2", text: "Zahlen", original: "Pay" }] } }]);
    sent.splice(0);
    for (const args of [{}, { path: "de.csv", data: "[]" }, { path: "none.csv" }, { path: "de.csv", column: "fr" }]) {
      expect((await call("figma_import_texts", args)).structuredContent, JSON.stringify(args)).toMatchObject({ code: "INVALID_PARAM", safeToRetry: true });
    }
    expect(sent).toEqual([]);
  });
});
