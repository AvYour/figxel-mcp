// figma_export_tokens: the file's tokens as CSS, a Tailwind theme or
// design-token JSON. The plugin op runs against the token fakes, the formatter
// on data, and the tool against real directories with a fake bridge.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { TOKEN_EXPORT_OPS } from "../src/plugin/ops/token-export.js";
import type { Bridge } from "../src/server/bridge.js";
import { checkModeSelector, DEFAULT_MODE_SELECTOR, formatTokens, GENERATED_MARK, kebab, type TokenFormatOptions } from "../src/server/token-format.js";
import { registerTokenExport, tokenFormat } from "../src/server/tools/token-export.js";
import type { TokenExport } from "../src/shared/token-export.js";
import { addStyle, alias, collection, ctx, install, uninstall, variable, w } from "./token-fakes.js";

const rgb = (r: number, g: number, b: number, a?: number) => ({ r: r / 255, g: g / 255, b: b / 255, ...(a === undefined ? {} : { a }) });
const read = () => TOKEN_EXPORT_OPS.export_tokens!.run(ctx({})) as Promise<TokenExport>;
const format = (data: TokenExport, options: Partial<TokenFormatOptions> = {}) =>
  formatTokens(data, { format: "css", styles: true, modeSelector: DEFAULT_MODE_SELECTOR, ...options });
/** The declarations inside `selector { … }`. */
const blockOf = (css: string, selector: string) =>
  (css.split(`\n${selector} {\n`)[1] ?? "").split("\n}")[0]!.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("/*"));

beforeEach(() => void install());
afterAll(uninstall);

/** Grey primitives whose value changes in Dark, and semantic colours that point at them. */
function theme() {
  const primitives = collection("Primitives", ["Light", "Dark"]);
  const grey = variable("grey/50", primitives, "COLOR", [rgb(250, 250, 250), rgb(20, 20, 20)]);
  const blue = variable("blue/500", primitives, "COLOR", [rgb(37, 99, 235), rgb(37, 99, 235)]);
  const semantic = collection("Semantic", ["Base"]);
  const bg = variable("color/bg/default", semantic, "COLOR", [alias(grey)]);
  const accent = variable("color/accent", semantic, "COLOR", [alias(blue)]);
  return { primitives, semantic, grey, blue, bg, accent };
}

describe("export_tokens — plugin op", () => {
  it("returns every variable by collection with its value per mode, aliases by id", async () => {
    const { grey, bg } = theme();
    bg.setVariableCodeSyntax("WEB", "var(--surface)");
    bg.description = " Page background ";
    const data = await read();
    expect(data.fileName).toBe("Doc");
    expect(data.collections.map((c) => [c.name, c.defaultMode, c.modes, c.variables.length])).toEqual([
      ["Primitives", "Light", ["Light", "Dark"], 2],
      ["Semantic", "Base", ["Base"], 2],
    ]);
    expect(data.collections[0]!.variables[0]!.values).toEqual({ Light: "#fafafa", Dark: "#141414" });
    expect(data.collections[1]!.variables[0]).toMatchObject({ values: { Base: { alias: grey.id } }, web: "var(--surface)", description: "Page background" });
    expect(data.external).toEqual({});
  });

  it("reads a library target an alias or a style leads to, and follows it to the end", async () => {
    const lib = collection("Library", ["Light"]);
    lib.remote = true;
    const deep = variable("brand/base", lib, "COLOR", [rgb(255, 0, 0)]);
    const shown = variable("brand/shown", lib, "COLOR", [alias(deep)]);
    deep.remote = shown.remote = true;
    variable("accent", collection("Local", ["Base"]), "COLOR", [alias(shown)]);
    const data = await read();
    expect(data.collections.map((c) => c.name)).toEqual(["Local"]);
    expect(data.external).toEqual({
      [shown.id]: { name: "brand/shown", collection: "Library", defaultMode: "Light", values: { Light: { alias: deep.id } } },
      [deep.id]: { name: "brand/base", collection: "Library", defaultMode: "Light", values: { Light: "#ff0000" } },
    });
  });

  it("styles come back as data: weight from the style's name, bound colours as aliases, shadows without the hidden ones", async () => {
    const { accent } = theme();
    addStyle("PAINT", { name: "Brand", paints: [{ type: "SOLID", color: rgb(0, 0, 0), boundVariables: { color: alias(accent) } }] });
    addStyle("PAINT", { name: "Scrim", paints: [{ type: "SOLID", color: rgb(0, 0, 0), opacity: 0.5 }, { type: "IMAGE", visible: false }] });
    addStyle("PAINT", { name: "Glow", paints: [{ type: "GRADIENT_LINEAR" }] });
    addStyle("TEXT", { name: "Heading/L", fontName: { family: "Inter", style: "Semi Bold Italic" }, fontSize: 32, lineHeight: { unit: "PIXELS", value: 40 }, letterSpacing: { unit: "PERCENT", value: -2 } });
    addStyle("EFFECT", {
      name: "Shadow/Card",
      effects: [
        { type: "DROP_SHADOW", color: rgb(0, 0, 0, 0.1), offset: { x: 0, y: 4 }, radius: 12, spread: 0, visible: true },
        { type: "INNER_SHADOW", color: rgb(0, 0, 0, 1), offset: { x: 0, y: 1 }, radius: 0, visible: false },
        { type: "LAYER_BLUR", radius: 4, visible: true },
      ],
    });
    const { styles } = await read();
    expect(styles.paint).toEqual([
      { name: "Brand", color: { alias: accent.id } },
      { name: "Scrim", color: "#00000080" },
      { name: "Glow", color: null, why: "1 paint(s): gradient linear" },
    ]);
    expect(styles.text[0]).toMatchObject({ family: "Inter", weight: 600, italic: true, size: 32, lineHeight: { unit: "PIXELS", value: 40 }, letterSpacing: { unit: "PERCENT", value: -2 } });
    expect(styles.effect[0]).toEqual({ name: "Shadow/Card", shadows: [{ inset: false, x: 0, y: 4, blur: 12, spread: 0, color: "#0000001a" }], why: "layer blur" });
  });
});

describe("formatTokens — CSS", () => {
  it("aliases stay var() references, and a mode redeclares what depends on a token it changes", async () => {
    theme();
    const { text, modes, variables } = format(await read());
    expect(text.startsWith(`/* ${GENERATED_MARK} (Doc).`)).toBe(true);
    expect(blockOf(text, ":root")).toEqual(["--grey-50: #fafafa;", "--blue-500: #2563eb;", "--color-bg-default: var(--grey-50);", "--color-accent: var(--blue-500);"]);
    // --color-bg-default is computed where it is declared: without this line a dark section inside a light page keeps the light value.
    expect(blockOf(text, '[data-theme="dark"]')).toEqual(["--grey-50: #141414;", "--color-bg-default: var(--grey-50);"]);
    expect(modes).toEqual(["Primitives: Dark"]);
    expect(variables).toBe(4);
  });

  it("units come from scopes, then from the name; pixels otherwise", async () => {
    const c = collection("Numbers", ["Base"]);
    const make = (name: string, value: number, scopes?: string[]) => {
      const v = variable(name, c, "FLOAT", [value]);
      if (scopes) v.scopes = scopes;
      return v;
    };
    make("space/4", 16);
    make("space/none", 0);
    make("space/-2", -8);
    make("bold", 700, ["FONT_WEIGHT"]);
    make("disabled", 40, ["OPACITY"]);
    make("font/weight/medium", 500);
    make("size/ratio", 1.2000000476837158);
    expect(blockOf(format(await read()).text, ":root")).toEqual([
      "--space-4: 16px;", "--space-none: 0;", "--space-neg-2: -8px;", "--bold: 700;", "--disabled: 40%;", "--font-weight-medium: 500;", "--size-ratio: 1.2;",
    ]);
  });

  it("an alias between two units, to a library or to a collection left out is written as its value", async () => {
    const { primitives } = theme();
    const raw = variable("700", primitives, "FLOAT", [700, 700]);
    const semantic = [...w.collections.values()][1]!;
    variable("font/bold", semantic, "FLOAT", [alias(raw)]).scopes = ["FONT_WEIGHT"];
    const lib = collection("Library", ["Light", "Dark"]);
    lib.remote = true;
    const far = variable("brand", lib, "COLOR", [rgb(255, 0, 0), rgb(0, 255, 0)]);
    far.remote = true;
    variable("color/brand", semantic, "COLOR", [alias(far)]);
    const data = await read();
    const all = format(data).text;
    expect(blockOf(all, ":root")).toContain("--font-bold: 700;");
    expect(blockOf(all, ":root")).toContain("--color-brand: #ff0000;");
    expect(blockOf(all, '[data-theme="dark"]')).toContain("--color-brand: #00ff00;");
    const one = format(data, { collections: ["semantic"] });
    expect(blockOf(one.text, ":root")).toContain("--color-bg-default: #fafafa;");
    expect(one.text).not.toMatch(/var\(/);
  });

  it("names: the WEB code syntax wins, a shared name gets its collection, and no name is used twice", async () => {
    const a = collection("Brand A", ["Base"]);
    const b = collection("Brand B", ["Base"]);
    variable("primary", a, "COLOR", [rgb(1, 1, 1)]);
    variable("primary", b, "COLOR", [rgb(2, 2, 2)]);
    variable("bgSurface", a, "COLOR", [rgb(3, 3, 3)]);
    variable("bg/surface", a, "COLOR", [rgb(4, 4, 4)]);
    variable("whatever", b, "COLOR", [rgb(5, 5, 5)]).setVariableCodeSyntax("WEB", "var(--primary)");
    const names = blockOf(format(await read()).text, ":root").map((l) => l.split(":")[0]);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(["--primary-brand-a", "--bg-surface-brand-a", "--bg-surface-brand-a-2", "--primary-brand-b", "--primary"]);
  });

  it("a broken alias, a cycle and a style that is not one colour are reported, never written", async () => {
    const c = collection("Colors", ["Base"]);
    variable("gone", c, "COLOR", [alias({ id: "VariableID:404" })]);
    const one = variable("one", c, "COLOR", []);
    const two = variable("two", c, "COLOR", [alias(one)]);
    one.valuesByMode[c.defaultModeId] = alias(two);
    variable("fine", c, "COLOR", [rgb(0, 0, 0)]);
    addStyle("PAINT", { name: "Photo", paints: [{ type: "IMAGE" }] });
    const { text, skipped } = format(await read());
    expect(blockOf(text, ":root")).toEqual(["--fine: #000000;"]);
    expect(skipped.map((s) => s.name)).toEqual(["Photo", "gone", "one", "two"]);
  });

  it("a colour with its own opacity variable resolves per mode", async () => {
    const c = collection("Colors", ["Light", "Dark"]);
    const ink = variable("ink", c, "COLOR", [rgb(0, 0, 0), rgb(255, 255, 255)]);
    const soft = variable("soft", c, "FLOAT", [50, 20]);
    soft.scopes = ["COLOR_OPACITY"];
    variable("ink/soft", c, "COLOR", [{ color: alias(ink), opacity: alias(soft) }, { color: alias(ink), opacity: alias(soft) }]);
    const { text } = format(await read());
    expect(blockOf(text, ":root")).toContain("--ink-soft: #00000080;");
    expect(blockOf(text, '[data-theme="dark"]')).toContain("--ink-soft: #ffffff33;");
  });

  it("text styles are classes that follow their bound variables; a name from the file cannot close a comment", async () => {
    const c = collection("Type */ :root{}", ["Base"]);
    const size = variable("size/lg", c, "FLOAT", [32]);
    addStyle("TEXT", {
      name: "Heading/L", fontName: { family: "Inter Tight", style: "Bold" }, fontSize: 32, lineHeight: { unit: "PERCENT", value: 125 },
      letterSpacing: { unit: "PERCENT", value: -2 }, textCase: "UPPER", boundVariables: { fontSize: alias(size) },
    });
    const { text } = format(await read());
    expect(blockOf(text, ".heading-l")).toEqual([
      'font-family: "Inter Tight";', "font-size: var(--size-lg);", "font-weight: 700;", "line-height: 1.25;", "letter-spacing: -0.02em;", "text-transform: uppercase;",
    ]);
    expect(text).toContain("/* Type * / :root{} */");
  });

  it("{collection} keeps two collections' modes apart; two modes on one selector are refused", async () => {
    variable("a", collection("Theme", ["Light", "Dark"]), "FLOAT", [1, 2]);
    variable("b", collection("Density", ["Cosy", "Compact"]), "FLOAT", [1, 2]);
    const data = await read();
    const { text } = format(data, { modeSelector: '[data-{collection}="{mode}"]' });
    expect(blockOf(text, '[data-theme="dark"]')).toEqual(["--a: 2px;"]);
    expect(blockOf(text, '[data-density="compact"]')).toEqual(["--b: 2px;"]);
    data.collections[1]!.modes.push("dark");
    expect(() => format(data)).toThrow(/Two modes would share the selector/);
    expect(() => checkModeSelector(".dark")).toThrow(/needs \{mode\}/);
    expect(() => checkModeSelector("@media (prefers-color-scheme: {mode})")).toThrow(/plain CSS selector/);
    expect(() => checkModeSelector(".{mode} { } body")).toThrow(/plain CSS selector/);
  });
});

describe("formatTokens — Tailwind and JSON", () => {
  it("Tailwind: names land in the namespaces that make utilities, in a static theme", async () => {
    const c = collection("Tokens", ["Light", "Dark"]);
    const make = (name: string, type: string, values: unknown[], scopes?: string[]) => {
      const v = variable(name, c, type, values);
      if (scopes) v.scopes = scopes;
    };
    make("colors/primary", "COLOR", [rgb(0, 0, 0), rgb(255, 255, 255)]);
    make("radius/md", "FLOAT", [8, 8]);
    make("space/4", "FLOAT", [16, 16]);
    make("size/lg", "FLOAT", [18, 18], ["FONT_SIZE"]);
    make("font/sans", "STRING", ["Inter Tight", "Inter Tight"], ["FONT_FAMILY"]);
    addStyle("TEXT", { name: "Body", fontSize: 16, lineHeight: { unit: "PIXELS", value: 24 } });
    const { text } = format(await read(), { format: "tailwind" });
    expect(blockOf(text, "@theme static")).toEqual([
      "--color-primary: #000000;", "--radius-md: 8px;", "--spacing-4: 16px;", "--text-lg: 18px;", '--font-sans: "Inter Tight";',
      "--text-body: 16px;", "--text-body--line-height: 24px;", "--text-body--font-weight: 400;",
    ]);
    expect(blockOf(text, '[data-theme="dark"]')).toEqual(["--color-primary: #ffffff;"]);
  });

  it("JSON follows the 2025.10 format: colour objects, dimensions, references, $root and modes under $extensions", async () => {
    const { semantic, grey } = theme();
    variable("color/bg", semantic, "COLOR", [alias(grey)]);
    variable("color/scrim", semantic, "COLOR", [rgb(0, 0, 0, 0.5)]);
    variable("space/{4}", semantic, "FLOAT", [16]);
    variable("label", semantic, "STRING", ["Hello"]);
    addStyle("TEXT", { name: "Body", fontSize: 16, lineHeight: { unit: "PIXELS", value: 24 }, letterSpacing: { unit: "PERCENT", value: 1 } });
    addStyle("TEXT", { name: "Auto", fontSize: 16 });
    const { text, notes } = format(await read(), { format: "json" });
    const json = JSON.parse(text) as Record<string, any>;
    expect(json.$description).toContain(GENERATED_MARK);
    expect(json.Primitives.grey["50"]).toEqual({
      $type: "color",
      $value: { colorSpace: "srgb", components: [0.9804, 0.9804, 0.9804], hex: "#fafafa" },
      $extensions: { figxel: { modes: { Light: { colorSpace: "srgb", components: [0.9804, 0.9804, 0.9804], hex: "#fafafa" }, Dark: { colorSpace: "srgb", components: [0.0784, 0.0784, 0.0784], hex: "#141414" } } } },
    });
    // "color/bg" is a token and the group of "color/bg/default".
    expect(json.Semantic.color.bg.$root).toEqual({ $type: "color", $value: "{Primitives.grey.50}" });
    expect(json.Semantic.color.bg.default.$value).toBe("{Primitives.grey.50}");
    expect(json.Semantic.color.scrim.$value).toEqual({ colorSpace: "srgb", components: [0, 0, 0], alpha: 0.502, hex: "#000000" });
    expect(json.Semantic.space["-4-"]).toEqual({ $type: "dimension", $value: { value: 16, unit: "px" } });
    expect(json["Text styles"].Body).toEqual({
      $type: "typography",
      $value: { fontFamily: "Inter", fontSize: { value: 16, unit: "px" }, fontWeight: 400, letterSpacing: { value: 0.16, unit: "px" }, lineHeight: 1.5 },
    });
    expect(json["Text styles"].Auto.$value).not.toHaveProperty("lineHeight");
    expect(notes).toEqual([expect.stringContaining('$type "string" or "boolean"'), expect.stringContaining("automatic line height")]);
  });

  it("an unknown collection and an empty file are refused with the way on", async () => {
    await expect(read().then((d) => format(d))).rejects.toMatchObject({ code: "INVALID_PARAM", hint: expect.stringContaining("figma_create_variables") });
    theme();
    await expect(read().then((d) => format(d, { collections: ["Nope"] }))).rejects.toMatchObject({ message: expect.stringContaining('"Nope"'), hint: expect.stringContaining("Primitives, Semantic") });
  });

  it("kebab keeps words, signs and other alphabets", () => {
    expect(["Colors/bgSurface Hover", "space/-4", "0_5", "Größe", "///"].map(kebab)).toEqual(["colors-bg-surface-hover", "space-neg-4", "0-5", "größe", "token"]);
  });
});

describe("figma_export_tokens — the tool", () => {
  type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;
  const dir = mkdtempSync(join(tmpdir(), "fmcp-tokens-"));
  let asked = 0;
  const tool = (): Handler => {
    let handler: Handler | undefined;
    const server = { registerTool: (_n: string, _c: unknown, h: Handler) => void (handler = h) } as unknown as McpServer;
    const bridge = { request: async () => (asked++, read()), statusAsync: async () => ({ sessions: [] }), status: () => ({ sessions: [] }) } as unknown as Bridge;
    registerTokenExport(server, bridge, { exportDir: dir, exportRoots: [] }, () => true);
    return handler!;
  };
  const extra = { signal: new AbortController().signal, sendNotification: async () => {}, _meta: {} };
  const structured = (r: CallToolResult) => r.structuredContent as Record<string, any>;
  beforeEach(() => {
    asked = 0;
    theme();
  });

  it("writes the file and returns its path and counts, not its text; a re-run replaces it", async () => {
    const run = tool();
    const first = structured(await run({ saveTo: "styles/tokens.css" }, extra));
    expect(first).toMatchObject({ format: "css", variables: 4, styles: 0, modes: ["Primitives: Dark"], path: join(dir, "styles/tokens.css") });
    expect(first).not.toHaveProperty("text");
    expect(readFileSync(first.path as string, "utf8")).toContain("--color-accent: var(--blue-500);");
    expect((await run({ saveTo: "styles/tokens.css" }, extra)).isError).toBeUndefined();
  });

  it("without saveTo the text comes back beside its counts", async () => {
    const r = await tool()({ format: "json" }, extra);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toMatchObject({ format: "json", variables: 4 });
    expect(JSON.parse((r.content[1] as { text: string }).text)).toHaveProperty("Semantic.color.accent");
  });

  it("a file it did not write is refused before Figma is asked, unless overwrite", async () => {
    const file = join(dir, "hand.css");
    writeFileSync(file, "body { margin: 0 }\n");
    const refused = await tool()({ saveTo: "hand.css" }, extra);
    expect(refused.isError).toBe(true);
    expect(structured(refused)).toMatchObject({ code: "INVALID_PARAM", safeToRetry: true });
    expect(asked).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("body { margin: 0 }\n");
    expect((await tool()({ saveTo: "hand.css", overwrite: true }, extra)).isError).toBeUndefined();
    expect(readFileSync(file, "utf8")).toContain(GENERATED_MARK);
  });

  it("a path outside the roots, a wrong extension and a bad selector are refused before Figma is asked", async () => {
    for (const args of [{ saveTo: "../out.css" }, { saveTo: "tokens.ts" }, { saveTo: "a.json", format: "tailwind" }, { modeSelector: ".dark" }]) {
      expect((await tool()(args, extra)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(asked).toBe(0);
    expect(existsSync(join(dir, "tokens.ts"))).toBe(false);
    expect(tokenFormat(undefined, "x.JSON")).toBe("json");
    expect(tokenFormat("tailwind", "x.css")).toBe("tailwind");
  });
});
