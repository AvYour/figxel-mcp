// figma_library_catalog: a library file's components and styles saved once,
// then found by name from any file.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LIBRARY_CATALOG_OPS } from "../src/plugin/library-catalog.js";
import type { Bridge } from "../src/server/bridge.js";
import { catalogFile, rank, registerLibraryCatalog } from "../src/server/tools/library-catalog.js";
import { addStyle, ctx, install, node, uninstall, w } from "./token-fakes.js";

type Any = Record<string, any>;
const snapshot = () => LIBRARY_CATALOG_OPS.library_catalog!.run(ctx({})) as Promise<Any>;

beforeEach(() => {
  install();
  Object.assign(w.figma, { loadAllPagesAsync: async () => {} });
  w.figma.root = { name: "Acorn UI", children: [w.page] };
});
afterAll(uninstall);

describe("the snapshot — plugin op", () => {
  it("lists sets instead of their variants, with what a caller can set, and what is not published", async () => {
    const status = (s: string) => ({ getPublishStatusAsync: async () => s });
    const set = node("COMPONENT_SET", w.page, {
      name: "Button", key: "k-set", description: "Starts an action", ...status("CURRENT"),
      componentPropertyDefinitions: {
        Size: { type: "VARIANT", defaultValue: "M", variantOptions: ["S", "M"] },
        "Label#1:0": { type: "TEXT", defaultValue: "Save" },
        "Icon#1:1": { type: "INSTANCE_SWAP", defaultValue: "4:5" },
      },
    });
    node("COMPONENT", set, { name: "Size=S", key: "k-variant" });
    node("COMPONENT", w.page, { name: "Divider", key: "k-divider", ...status("UNPUBLISHED") });
    node("COMPONENT", w.page, { name: "No key", key: "" });
    const s = addStyle("PAINT", { name: "Brand", paints: [{ type: "SOLID", color: { r: 0, g: 0, b: 1 } }] });
    const r = await snapshot();
    expect(r.library).toBe("Acorn UI");
    expect(r.components).toEqual([
      { kind: "component_set", key: "k-set", name: "Button", page: "Page 1", description: "Starts an action", properties: { Size: ["S", "M"], Label: "TEXT = Save", Icon: "INSTANCE_SWAP" } },
      { kind: "component", key: "k-divider", name: "Divider", page: "Page 1", published: false },
    ]);
    expect(r.styles).toEqual([expect.objectContaining({ kind: "style", key: s.key, name: "Brand", type: "PAINT", value: expect.stringMatching(/#0000ff/i) })]);
  });
});

describe("the tool", () => {
  type Handler = (args: Any, extra: unknown) => Promise<CallToolResult>;
  const dir = mkdtempSync(join(tmpdir(), "fmcp-catalog-"));
  let answer: Any = {};
  const sent: string[] = [];
  let handler: Handler | undefined;
  registerLibraryCatalog(
    { registerTool: (_n: string, _c: unknown, h: Handler) => void (handler = h) } as unknown as McpServer,
    { request: async (op: string) => (sent.push(op), answer), statusAsync: async () => ({ sessions: [] }), status: () => ({ sessions: [] }) } as unknown as Bridge,
    { exportDir: dir, exportRoots: [] },
    () => true,
  );
  const call = async (args: Any) => {
    const r = await handler!(args, { signal: new AbortController().signal, sendNotification: async () => {}, _meta: {} });
    return { isError: r.isError === true, ...(r.structuredContent as Any) } as Any;
  };

  it("says how to save a library while there is none", async () => {
    expect(await call({ query: "button" })).toMatchObject({ isError: true, code: "INVALID_PARAM", hint: expect.stringContaining("save: true") });
  });

  it("saves the open library, then finds by name without asking Figma", async () => {
    answer = {
      library: "Acorn UI",
      components: [
        { kind: "component_set", key: "1", name: "Button", properties: { Size: ["S", "M"] } },
        { kind: "component", key: "2", name: "Icon Button" },
        { kind: "component", key: "3", name: "Chip", description: "A small button-like filter", published: false },
        { kind: "component", key: "4", name: "Card" },
      ],
      styles: [{ kind: "style", key: "5", name: "Button label", type: "TEXT", value: "Inter Medium 14" }],
    };
    expect(await call({ save: true })).toMatchObject({ isError: false, library: "Acorn UI", components: 4, styles: 1, unpublished: 1, path: join(dir, "libraries", "Acorn UI.json") });
    expect(JSON.parse(readFileSync(join(dir, "libraries", "Acorn UI.json"), "utf8")).savedAt).toMatch(/^\d{4}-/);
    sent.length = 0;
    const r = await call({ query: "button" });
    expect(r.results.map((x: Any) => x.key)).toEqual(["1", "5", "2", "3"]);
    expect(r.results[0]).toEqual({ kind: "component_set", key: "1", name: "Button", properties: { Size: ["S", "M"] }, library: "Acorn UI" });
    expect((await call({ query: "button", kind: "style" })).results.map((x: Any) => x.key)).toEqual(["5"]);
    expect(await call({ limit: 2 })).toMatchObject({ total: 5, note: expect.stringContaining("first 2 of 5") });
    expect(await call({ library: "nope" })).toMatchObject({ isError: true, message: expect.stringContaining("Acorn UI") });
    expect(sent).toEqual([]);
  });

  it("a file that is no catalog is named, not fatal; an empty file saves nothing", async () => {
    mkdirSync(join(dir, "libraries"), { recursive: true });
    writeFileSync(join(dir, "libraries", "broken.json"), "{");
    expect((await call({ query: "card" })).unreadable).toEqual([join(dir, "libraries", "broken.json")]);
    answer = { library: "Empty", components: [], styles: [] };
    expect(await call({ save: true })).toMatchObject({ isError: true, hint: expect.stringContaining("library file") });
  });

  it("file names stay inside the folder, in any alphabet; every word of a query has to match", () => {
    expect(catalogFile("../../etc/passwd")).toBe("etc-passwd.json");
    expect(catalogFile("Größe: Ünits")).toBe("Größe- Ünits.json");
    expect(catalogFile("...")).toBe("library.json");
    const e = { kind: "component" as const, key: "k", name: "Button / Primary", description: "Main action" };
    expect([rank(e, "button / primary"), rank(e, "but"), rank(e, "primary button"), rank(e, "action primary"), rank(e, "button ghost"), rank(e, "")]).toEqual([0, 1, 2, 3, null, 3]);
  });
});
