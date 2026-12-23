// figma_export_tokens, the plugin's half: every local variable with its value
// per mode, and every local paint, text and effect style, as structured data.
// The bridge turns it into CSS, a Tailwind theme or design-token JSON and
// writes the file (src/server/token-format.ts) — the sandbox has no disk.
//
// An alias stays an alias, by id. Its target may live in a library, which the
// local list does not hold; those targets are read by id and returned under
// `external` with their own values, so the bridge can write a value where the
// file it makes would otherwise point at a name nothing defines.

import type { OpContext, PluginOp } from "./index.js";
import type { ExternalToken, TokenCollection, TokenExport, TokenShadow, TokenStyles, TokenValue } from "../../shared/token-export.js";
import { createPacer } from "../chunk.js";
import { num, r2 } from "../dialect.js";
import { hexa, isAlias, styleBindings, TokenNames, valueText, variablesApi, type CollectionRecord, type VariableRecord } from "../tokens.js";
import { styleWeight } from "../write.js";

type Any = Record<string, unknown>;
const api = () => (globalThis as unknown as { figma: Any & { root: { name: string } } }).figma;

const isRgb = (v: unknown): v is { r: number; g: number; b: number; a?: number } =>
  !!v && typeof v === "object" && typeof (v as Any).r === "number" && typeof (v as Any).g === "number" && typeof (v as Any).b === "number";

/** One stored value as data; undefined for a kind this op does not know (a motion easing, say). */
function tokenValue(raw: unknown): TokenValue | undefined {
  if (isAlias(raw)) return { alias: raw.id };
  if (typeof raw === "string" || typeof raw === "boolean") return raw;
  // Single precision reads back as 1.2000000476837158; valueText tidies it, as every read does.
  if (typeof raw === "number") return Number(valueText(raw));
  if (isRgb(raw)) return hexa(raw);
  if (raw && typeof raw === "object" && "color" in (raw as Any)) {
    const color = tokenValue((raw as Any).color);
    const opacity = tokenValue((raw as Any).opacity);
    return color === undefined || opacity === undefined ? undefined : { color, opacity };
  }
  return undefined;
}

/** Every variable id inside a value. */
function idsIn(v: TokenValue | undefined | null): string[] {
  if (!v || typeof v !== "object") return [];
  if ("alias" in v) return [v.alias];
  return [...idsIn(v.color), ...idsIn(v.opacity)];
}

const modeName = (c: Pick<CollectionRecord, "modes" | "defaultModeId">) => c.modes.find((m) => m.modeId === c.defaultModeId)?.name ?? c.modes[0]?.name ?? "";

/** Values keyed by mode name; two modes sharing a name keep both, the later with its id, as figma_get_variable_defs does. */
function valuesOf(v: VariableRecord, c: Pick<CollectionRecord, "modes"> | undefined): Record<string, TokenValue> {
  const out: Record<string, TokenValue> = {};
  for (const m of c?.modes ?? Object.keys(v.valuesByMode ?? {}).map((modeId) => ({ modeId, name: modeId }))) {
    const value = tokenValue(v.valuesByMode?.[m.modeId]);
    if (value !== undefined) out[m.name in out ? `${m.name} (${m.modeId})` : m.name] = value;
  }
  return out;
}

const describe = (o: { description?: unknown }) => (typeof o.description === "string" && o.description.trim() ? { description: o.description.trim() } : {});

/** The colour of a paint or a shadow: its variable when one is bound, else the hex with the opacity folded in. */
function boundColor(entry: Any, opacity: number): TokenValue | undefined {
  const bound = (entry.boundVariables as Any | undefined)?.color;
  if (isAlias(bound)) return opacity < 1 ? { color: { alias: bound.id }, opacity: r2(opacity * 100) } : { alias: bound.id };
  return isRgb(entry.color) ? hexa({ ...entry.color, a: (entry.color.a ?? 1) * opacity }) : undefined;
}

const visible = (list: unknown): Any[] => (Array.isArray(list) ? (list as Any[]).filter((e) => e && e.visible !== false) : []);
const kinds = (list: Any[]) => [...new Set(list.map((e) => String(e.type).toLowerCase().replace(/_/g, " ")))].join(", ");

function paintStyle(s: Any): TokenStyles["paint"][number] {
  const paints = visible(s.paints);
  const base = { name: String(s.name), ...describe(s) };
  const only = paints.length === 1 && paints[0]!.type === "SOLID" ? paints[0]! : undefined;
  const color = only ? boundColor(only, num(only.opacity) ?? 1) : undefined;
  return color !== undefined ? { ...base, color } : { ...base, color: null, why: paints.length ? `${paints.length} paint(s): ${kinds(paints)}` : "no visible paint" };
}

function textStyle(s: Any): TokenStyles["text"][number] {
  const font = (s.fontName as { family?: string; style?: string } | undefined) ?? {};
  const length = (v: unknown) => {
    const l = v as { unit?: string; value?: number } | undefined;
    return { unit: l?.unit ?? "AUTO", ...(typeof l?.value === "number" ? { value: r2(l.value) } : {}) };
  };
  return {
    name: String(s.name),
    ...describe(s),
    family: font.family ?? "",
    ...styleWeight(font.style ?? "Regular"),
    size: r2(num(s.fontSize) ?? 0),
    lineHeight: length(s.lineHeight),
    letterSpacing: length(s.letterSpacing),
    ...(typeof s.textCase === "string" && s.textCase !== "ORIGINAL" ? { textCase: s.textCase } : {}),
    ...(typeof s.textDecoration === "string" && s.textDecoration !== "NONE" ? { textDecoration: s.textDecoration } : {}),
    bound: Object.fromEntries(styleBindings(s)),
  };
}

function effectStyle(s: Any): TokenStyles["effect"][number] {
  const effects = visible(s.effects);
  const shadows: TokenShadow[] = [];
  const others: Any[] = [];
  for (const e of effects) {
    const color = e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW" ? boundColor(e, 1) : undefined;
    if (color === undefined) {
      others.push(e);
      continue;
    }
    const offset = (e.offset as { x?: number; y?: number } | undefined) ?? {};
    shadows.push({ inset: e.type === "INNER_SHADOW", x: r2(offset.x ?? 0), y: r2(offset.y ?? 0), blur: r2(num(e.radius) ?? 0), spread: r2(num(e.spread) ?? 0), color });
  }
  const why = others.length ? kinds(others) : effects.length ? undefined : "no visible effect";
  return { name: String(s.name), ...describe(s), shadows, ...(why ? { why } : {}) };
}

/** The library variables `ids` lead to, aliases followed, until every id is a local or an external one. */
async function externals(ids: Iterable<string>, local: ReadonlySet<string>): Promise<Record<string, ExternalToken>> {
  const names = new TokenNames();
  const out: Record<string, ExternalToken> = {};
  const queue = [...ids];
  const seen = new Set<string>(local);
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const v = await names.variable(id);
    if (!v) continue; // deleted, or its library is gone: the bridge reports the alias as broken
    const c = await names.collection(v.variableCollectionId);
    const values = valuesOf(v, c ?? undefined);
    out[id] = { name: v.name, collection: c?.name ?? null, defaultMode: c ? modeName(c) : (Object.keys(values)[0] ?? ""), values };
    for (const value of Object.values(values)) queue.push(...idsIn(value));
  }
  return out;
}

const exportTokens: PluginOp = {
  write: false,
  async run(ctx: OpContext): Promise<TokenExport> {
    const vars = variablesApi("getLocalVariableCollectionsAsync", "getLocalVariablesAsync");
    const cols = await vars.getLocalVariableCollectionsAsync!();
    const all = await vars.getLocalVariablesAsync!();
    const pacer = createPacer(all.length, {
      yieldToHost: ctx.yieldToHost,
      onProgress: (done, total) => ctx.progress(done, total, "reading tokens"),
      isCancelled: ctx.isCancelled,
    });
    const collections: TokenCollection[] = cols.map((c) => ({ id: c.id, name: c.name, defaultMode: modeName(c), modes: c.modes.map((m) => m.name), variables: [] }));
    const byId = new Map(cols.map((c, i) => [c.id, { record: c, out: collections[i]! }]));
    const wanted = new Set<string>();
    for (const v of all) {
      const col = byId.get(v.variableCollectionId);
      if (!col) continue;
      const values = valuesOf(v, col.record);
      const web = v.codeSyntax?.WEB?.trim();
      col.out.variables.push({ id: v.id, name: v.name, type: v.resolvedType, scopes: [...(v.scopes ?? [])], ...describe(v), ...(web ? { web } : {}), values });
      for (const value of Object.values(values)) for (const id of idsIn(value)) wanted.add(id);
      await pacer.tick();
    }

    const figma = api();
    const local = async (reader: string) => {
      const read = figma[reader] as (() => Promise<readonly Any[]>) | undefined;
      return typeof read === "function" ? await read.call(figma) : []; // absent outside Figma Design
    };
    const styles: TokenStyles = {
      paint: (await local("getLocalPaintStylesAsync")).map(paintStyle),
      text: (await local("getLocalTextStylesAsync")).map(textStyle),
      effect: (await local("getLocalEffectStylesAsync")).map(effectStyle),
    };
    for (const s of styles.paint) for (const id of idsIn(s.color)) wanted.add(id);
    for (const s of styles.text) for (const id of Object.values(s.bound)) wanted.add(id);
    for (const s of styles.effect) for (const shadow of s.shadows) for (const id of idsIn(shadow.color)) wanted.add(id);

    return { fileName: String(figma.root.name), collections, external: await externals(wanted, new Set(all.map((v) => v.id))), styles };
  },
};

export const TOKEN_EXPORT_OPS: Record<string, PluginOp> = { export_tokens: exportTokens };
