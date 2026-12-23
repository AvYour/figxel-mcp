// Where a variable or a style is used, and swapping it for another one:
// figma_search_nodes { uses } and figma_replace_usages.
//
// Retiring a token by hand means finding every layer that holds it, rebinding
// each field, and then the aliases and styles built on it; what is missed keeps
// the old value for good. Three things make it more than a loop over nodes:
//
//   - A layer inside an instance shows what its main component says. Writing on
//     it would turn an inherited value into an override that no longer follows
//     the component. So such a layer is written only where it is an override
//     already: where the layer it comes from does not use the token itself.
//   - A text may hold the token on some of its characters only, where the node's
//     own field reads as mixed.
//   - An alias must not end up pointing at itself through the new token.
//
// Everything is read and planned before the first write, so a dry run is the
// same plan, not a second implementation.

import { BridgeError, ErrorCode } from "../shared/errors.js";
import { applyStyle, findStyle, findVariable, fontsOf, loadFontsToBind, type StyleTarget, type VariableLike } from "./bind.js";
import { createPacer } from "./chunk.js";
import { beforeMutating } from "./guard.js";
import type { OpContext, PluginOp } from "./ops/index.js";
import { ensureLoaded, loadAllPages } from "./pages.js";
import { bool, byId, pagesOf, reqStr, selectionOf, str, walk, type FigmaLike, type NodeLike } from "./read.js";
import { isAlias, type VariableRecord, type VariablesApi } from "./tokens.js";
import { localStyles } from "./write.js";

type Any = Record<string, unknown>;
interface FigmaUsages extends FigmaLike {
  variables?: VariablesApi;
  getStyleByIdAsync?(id: string): Promise<Any | null>;
  loadFontAsync?(font: { family: string; style: string }): Promise<void>;
  getLocalPaintStylesAsync?(): Promise<readonly Any[]>;
  getLocalTextStylesAsync?(): Promise<readonly Any[]>;
  getLocalEffectStylesAsync?(): Promise<readonly Any[]>;
  getLocalGridStylesAsync?(): Promise<readonly Any[]>;
}
const api = () => (globalThis as unknown as { figma: FigmaUsages }).figma;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A getter that throws on a node type it does not fit reads as absent. */
function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

// ── the token ───────────────────────────────────────────────────────────────

export type TokenRef = { kind: "variable"; id: string; name: string; type: string; variable: VariableLike } | { kind: "style"; id: string; name: string; type: string };

const styleRef = (s: { id: string; name: string; kind: string }): TokenRef => ({ kind: "style", id: s.id, name: s.name, type: s.kind });
const variableRef = (v: VariableLike): TokenRef => ({ kind: "variable", id: v.id, name: v.name, type: v.resolvedType, variable: v });

/** A variable or a style by id, or by the exact name of a local one; a name that several share is refused with their ids. */
export async function findToken(ref: string, field: string): Promise<TokenRef> {
  const id = ref.trim();
  if (id.startsWith("VariableID:")) return variableRef(await findVariable({ id }));
  if (id.startsWith("S:")) return styleRef(await findStyle({ id }));
  const vars = (await api().variables?.getLocalVariablesAsync?.()) ?? [];
  const hits: TokenRef[] = [
    ...vars.filter((v) => v.name === id).map((v) => variableRef(v)),
    ...(await localStyles(api() as never)).filter((s) => s.name === id).map(styleRef),
  ];
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) {
    throw new BridgeError(ErrorCode.INVALID_PARAM, `\`${field}\` "${id}" is the name of ${hits.length} tokens.`, {
      hint: `Pass one by id: ${hits.map((h) => `${h.id} (${h.type.toLowerCase()} ${h.kind})`).join(", ")}.`,
    });
  }
  throw new BridgeError(ErrorCode.INVALID_PARAM, `\`${field}\`: this file has no variable or style named "${id}".`, {
    hint: "Names are exact, groups included (\"color/bg/default\"); figma_get_variable_defs and figma_get_styles list them. A library token goes by id.",
  });
}

export const describeToken = (t: TokenRef) => ({ kind: t.kind, id: t.id, name: t.name, type: t.type });

// ── where a node uses it ────────────────────────────────────────────────────

/** Whether an alias to `id` is anywhere inside a boundVariables value. */
function holds(v: unknown, id: string, depth = 0): boolean {
  if (isAlias(v)) return v.id === id;
  if (Array.isArray(v)) return v.some((x) => holds(x, id, depth + 1));
  return !!v && typeof v === "object" && depth < 3 && Object.values(v).some((x) => holds(x, id, depth + 1));
}
/** A paint's own binding, or one of a gradient's stops'. */
const paintUses = (p: Any, id: string) => holds(p.boundVariables, id) || (Array.isArray(p.gradientStops) && (p.gradientStops as Any[]).some((s) => holds(s.boundVariables, id)));

const LISTS = ["fills", "strokes", "effects", "layoutGrids"] as const;
export const STYLE_SLOT: Record<string, StyleTarget> = {
  fillStyleId: "fill", strokeStyleId: "stroke", effectStyleId: "effect", textStyleId: "text", gridStyleId: "grid",
};
interface Segment extends Any {
  start: number;
  end: number;
}
const segments = (n: Any, fields: string[]): Segment[] =>
  (typeof n.getStyledTextSegments === "function" ? safe(() => (n.getStyledTextSegments as (f: string[]) => Segment[]).call(n, fields)) : undefined) ?? [];

/** The fields of `node` that hold the token: "fills", "paddingTop", "componentProperties", "textStyleId". */
export function fieldsUsing(node: NodeLike, token: TokenRef): string[] {
  const n = node as unknown as Any;
  if (token.kind === "style") {
    return Object.keys(STYLE_SLOT).filter((slot) => {
      const id = safe(() => n[slot]);
      return typeof id === "symbol" ? segments(n, [slot]).some((s) => s[slot] === token.id) : id === token.id;
    });
  }
  const out = new Set<string>();
  for (const [field, bound] of Object.entries((safe(() => n.boundVariables) as Any | undefined) ?? {})) {
    if (holds(bound, token.id)) out.add(field === "textRangeFills" ? "fills" : field);
  }
  for (const list of LISTS) {
    const value = safe(() => n[list]);
    if (Array.isArray(value) && (value as Any[]).some((e) => paintUses(e, token.id))) out.add(list);
    else if (list === "fills" && typeof value === "symbol" && segments(n, ["fills"]).some((s) => (s.fills as Any[]).some((p) => paintUses(p, token.id)))) out.add(list);
  }
  return [...out];
}

// ── tokens built on it ──────────────────────────────────────────────────────

/** Local variables with a value that points at this one, and local styles bound to it. */
export async function tokensUsing(token: TokenRef): Promise<{ variables: VariableRecord[]; styles: Any[] }> {
  if (token.kind === "style") return { variables: [], styles: [] };
  const f = api();
  const variables = ((await f.variables?.getLocalVariablesAsync?.()) ?? []).filter((v) => Object.values(v.valuesByMode ?? {}).some((value) => holds(value, token.id)));
  const styles: Any[] = [];
  for (const read of ["getLocalPaintStylesAsync", "getLocalTextStylesAsync", "getLocalEffectStylesAsync", "getLocalGridStylesAsync"] as const) {
    for (const s of (await f[read]?.()) ?? []) {
      const lists = [s.paints, s.effects, s.layoutGrids].flatMap((l) => (Array.isArray(l) ? (l as Any[]) : []));
      if (holds(s.boundVariables, token.id) || lists.some((e) => paintUses(e, token.id))) styles.push(s);
    }
  }
  return { variables, styles };
}

// ── what a write should touch ───────────────────────────────────────────────

/** What becomes of one use: written here, following its main component, or out of reach. */
type Fate = "write" | "follows" | "outside" | "library";

const insideInstance = (node: NodeLike) => node.id.startsWith("I");

function isRemote(node: NodeLike): boolean {
  for (let n: NodeLike | null | undefined = node; n; n = n.parent) if ((n as unknown as Any).remote === true) return true;
  return false;
}

/** The layer a layer of an instance comes from: "I1:2;3:4" shows 3:4 of the main component, "I1:2;3:4;5:6" shows "I3:4;5:6". */
async function sourceOf(node: NodeLike): Promise<NodeLike | null> {
  if (insideInstance(node)) {
    const rest = node.id.split(";").slice(1);
    const id = rest.length > 1 ? `I${rest.join(";")}` : rest[0];
    const found = id ? await api().getNodeByIdAsync(id).catch(() => null) : null;
    return found && !isRemote(found) ? found : null;
  }
  const main = (node as unknown as { getMainComponentAsync?: () => Promise<NodeLike | null> }).getMainComponentAsync;
  const found = typeof main === "function" ? await main.call(node).catch(() => null) : null;
  return found && !isRemote(found) ? found : null;
}

interface Use {
  node: NodeLike;
  fields: string[];
}

/** Decides, per use, whether to write it (see the header); `scanned` holds the ids of every use in scope. */
function judge(token: TokenRef, scanned: ReadonlySet<string>) {
  const memo = new Map<string, Promise<Fate>>();
  const fate = (node: NodeLike, field: string): Promise<Fate> => {
    const key = `${node.id} ${field}`;
    let known = memo.get(key);
    if (!known) memo.set(key, (known = decide(node, field)));
    return known;
  };
  const decide = async (node: NodeLike, field: string): Promise<Fate> => {
    const own: Fate = scanned.has(node.id) ? "write" : "outside";
    if (!insideInstance(node) && node.type !== "INSTANCE") return own;
    const source = await sourceOf(node);
    if (!source) return "library";
    if (!fieldsUsing(source, token).includes(field)) return own; // an override: the token was set right here
    const up = await fate(source, field);
    return up === "write" ? "follows" : up;
  };
  return fate;
}

// ── writing ─────────────────────────────────────────────────────────────────

const aliasTo = (v: { id: string }) => ({ type: "VARIABLE_ALIAS", id: v.id });

function rebindPaints(paints: readonly Any[], from: string, to: VariableLike): unknown[] {
  const vars = api().variables!;
  return paints.map((p) => {
    if (holds(p.boundVariables, from)) return vars.setBoundVariableForPaint!(p, "color", to);
    if (!paintUses(p, from)) return p;
    return { ...p, gradientStops: (p.gradientStops as Any[]).map((s) => (holds(s.boundVariables, from) ? { ...s, boundVariables: { color: aliasTo(to) } } : s)) };
  });
}

function rebindEntries(entries: readonly Any[], from: string, bind: (entry: unknown, field: string) => unknown): unknown[] {
  return entries.map((e) => {
    let next: unknown = e;
    for (const [field, bound] of Object.entries((e.boundVariables as Any | undefined) ?? {})) if (holds(bound, from)) next = bind(next, field);
    return next;
  });
}
const rebindEffects = (list: readonly Any[], from: string, to: VariableLike) => rebindEntries(list, from, (e, f) => api().variables!.setBoundVariableForEffect!(e, f, to));
const rebindGrids = (list: readonly Any[], from: string, to: VariableLike) => rebindEntries(list, from, (g, f) => api().variables!.setBoundVariableForLayoutGrid!(g, f, to));

type Writable = Any & { type: string; setBoundVariable?(field: string, v: VariableLike): void };

async function writeVariable(node: Writable, field: string, from: string, to: VariableLike): Promise<void> {
  if (node.type === "TEXT") await loadFontsToBind(node, [field], to);
  if (field === "fills" || field === "strokes") {
    if (Array.isArray(node[field])) {
      node[field] = rebindPaints(node[field] as Any[], from, to);
      return;
    }
    for (const s of segments(node, ["fills"])) {
      const fills = s.fills as Any[];
      if (fills.some((p) => paintUses(p, from))) (node.setRangeFills as (a: number, b: number, p: unknown[]) => void)(s.start, s.end, rebindPaints(fills, from, to));
    }
    return;
  }
  if (field === "effects") return void (node.effects = rebindEffects(node.effects as Any[], from, to));
  if (field === "layoutGrids") return void (node.layoutGrids = rebindGrids(node.layoutGrids as Any[], from, to));
  const bound = (node.boundVariables as Any | undefined)?.[field];
  if (field === "componentProperties") {
    const names = Object.entries((bound as Any | undefined) ?? {}).filter(([, v]) => holds(v, from)).map(([name]) => name);
    (node.setProperties as (p: Any) => void)(Object.fromEntries(names.map((name) => [name, aliasTo(to)])));
    return;
  }
  // A text field reads as a list, one alias per run of characters.
  if (node.type === "TEXT" && Array.isArray(bound) && typeof node.setRangeBoundVariable === "function") {
    for (const s of segments(node, ["boundVariables"])) {
      if (holds((s.boundVariables as Any | undefined)?.[field], from)) (node.setRangeBoundVariable as (a: number, b: number, f: string, v: VariableLike) => void)(s.start, s.end, field, to);
    }
    return;
  }
  if (typeof node.setBoundVariable !== "function") throw new Error(`a ${node.type} cannot bind variables`);
  node.setBoundVariable(field, to);
}

const RANGE_SETTER: Record<string, string> = { fillStyleId: "setRangeFillStyleIdAsync", textStyleId: "setRangeTextStyleIdAsync" };

async function writeStyle(node: Writable, slot: string, from: string, to: TokenRef): Promise<void> {
  if (node.type === "TEXT") {
    const next = to.type === "TEXT" ? ((await api().getStyleByIdAsync?.(to.id))?.fontName as { family: string; style: string } | undefined) : undefined;
    for (const f of [...fontsOf(node), ...(next ? [next] : [])]) await api().loadFontAsync?.(f).catch(() => undefined);
  }
  if (typeof node[slot] !== "symbol") return applyStyle(node, to.id, STYLE_SLOT[slot]!);
  const set = node[RANGE_SETTER[slot] ?? ""];
  if (typeof set !== "function") throw new Error(`its ${slot} is mixed and cannot be set by range`);
  for (const s of segments(node, [slot])) if (s[slot] === from) await (set as (a: number, b: number, id: string) => Promise<void>).call(node, s.start, s.end, to.id);
}

/** A variable's value with the alias swapped, inside a colour with its own opacity too. */
function swapValue(value: unknown, from: string, to: VariableLike): unknown {
  if (isAlias(value)) return value.id === from ? aliasTo(to) : value;
  if (!value || typeof value !== "object" || !("color" in value)) return value;
  const v = value as Any;
  return { ...v, color: swapValue(v.color, from, to), opacity: swapValue(v.opacity, from, to) };
}

/** Whether `start` takes its value from `target`, through any number of aliases. */
function leadsTo(start: string, target: string, all: ReadonlyMap<string, VariableRecord>): boolean {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const value of Object.values(all.get(id)?.valuesByMode ?? {})) {
      for (const part of isAlias(value) ? [value] : value && typeof value === "object" ? Object.values(value as Any) : []) if (isAlias(part)) stack.push(part.id);
    }
  }
  return false;
}

async function writeStyleTokens(style: Any, from: string, to: VariableLike): Promise<void> {
  if (style.type === "TEXT") {
    await api().loadFontAsync?.(style.fontName as { family: string; style: string }).catch(() => undefined);
    for (const [field, bound] of Object.entries((style.boundVariables as Any | undefined) ?? {})) {
      if (holds(bound, from)) (style.setBoundVariable as (f: string, v: VariableLike) => void)(field, to);
    }
  } else if (style.type === "PAINT") style.paints = rebindPaints(style.paints as Any[], from, to);
  else if (style.type === "EFFECT") style.effects = rebindEffects(style.effects as Any[], from, to);
  else if (style.type === "GRID") style.layoutGrids = rebindGrids(style.layoutGrids as Any[], from, to);
}

// ── figma_replace_usages ────────────────────────────────────────────────────

const ITEMS_SHOWN = 100;

async function rootsOf(ctx: OpContext, scope: string): Promise<NodeLike[]> {
  const f = api();
  if (scope === "document") {
    await loadAllPages();
    return pagesOf(f);
  }
  if (scope === "selection") {
    const sel = selectionOf(f);
    if (!sel.length) throw new BridgeError(ErrorCode.INVALID_PARAM, '`scope: "selection"` but nothing is selected.');
    return [...sel];
  }
  if (scope === "page") return [f.currentPage];
  if (scope !== "subtree") throw new BridgeError(ErrorCode.INVALID_PARAM, "`scope` must be page, selection, subtree or document.");
  const root = await byId(f, reqStr(ctx.params, "nodeId"));
  await ensureLoaded(root as { type: string });
  return [root];
}

const replaceUsages: PluginOp = {
  write: true,
  async run(ctx: OpContext) {
    const dryRun = bool(ctx.params, "dryRun", false);
    const plan = await beforeMutating(async () => {
      const from = await findToken(reqStr(ctx.params, "from"), "from");
      const to = await findToken(reqStr(ctx.params, "to"), "to");
      if (from.id === to.id) throw new BridgeError(ErrorCode.INVALID_PARAM, "`from` and `to` are the same token.");
      if (from.kind !== to.kind || from.type !== to.type) {
        throw new BridgeError(ErrorCode.INVALID_PARAM, `"${from.name}" is a ${from.type} ${from.kind} and "${to.name}" a ${to.type} ${to.kind}; one cannot stand in for the other.`);
      }
      const scope = str(ctx.params, "scope") ?? (str(ctx.params, "nodeId") ? "subtree" : "page");
      const uses: Use[] = [];
      for (const root of await rootsOf(ctx, scope)) {
        await walk(root, (node) => {
          if (node.type === "PAGE") return;
          const fields = fieldsUsing(node, from);
          if (fields.length) uses.push({ node, fields });
        }, ctx);
      }
      const fateOf = judge(from, new Set(uses.map((u) => u.node.id)));
      const writes: Use[] = [];
      const left = { follows: 0, outside: 0, library: 0 };
      for (const use of uses) {
        const mine: string[] = [];
        for (const field of use.fields) {
          const fate = await fateOf(use.node, field);
          if (fate === "write") mine.push(field);
          else left[fate]++;
        }
        if (mine.length) writes.push({ node: use.node, fields: mine });
      }
      // Tokens belong to the file, not to a part of it: they change with the whole document, or when asked.
      const built = await tokensUsing(from);
      const wantTokens = bool(ctx.params, "tokens", scope === "document");
      const all = new Map(((await api().variables?.getLocalVariablesAsync?.()) ?? []).map((v) => [v.id, v]));
      const circular = built.variables.filter((v) => leadsTo(to.id, v.id, all));
      return { from, to, scope, writes, left, built, wantTokens, circular };
    });
    const { from, to, writes, left, built, wantTokens, circular } = plan;

    const items: Array<Record<string, unknown>> = [];
    const label = (u: Use) => ({ id: u.node.id, name: u.node.name, type: u.node.type, fields: u.fields });
    const pacer = createPacer(writes.length, { yieldToHost: ctx.yieldToHost, isCancelled: ctx.isCancelled, onProgress: (done, total) => ctx.progress(done, total, "replacing") });
    const done: string[] = [];
    for (const use of writes) {
      const failed: string[] = [];
      if (!dryRun) {
        for (const field of use.fields) {
          try {
            const node = use.node as unknown as Writable;
            if (to.kind === "variable") await writeVariable(node, field, from.id, to.variable);
            else await writeStyle(node, field, from.id, to);
          } catch (err) {
            failed.push(`${field}: ${message(err)}`);
          }
        }
      }
      items.push({ ...label(use), ok: failed.length === 0, ...(failed.length ? { error: failed.join("; ") } : {}) });
      if (failed.length < use.fields.length) done.push(use.node.id);
      await pacer.tick();
    }
    if (!dryRun) ctx.touched?.(done);

    const tokens: Array<Record<string, unknown>> = [];
    if (to.kind === "variable" && wantTokens) {
      for (const v of built.variables) {
        const entry = { kind: "variable", id: v.id, name: v.name };
        if (circular.includes(v)) {
          tokens.push({ ...entry, ok: false, error: `"${to.name}" takes its own value from it` });
          continue;
        }
        try {
          if (!dryRun) for (const [mode, value] of Object.entries(v.valuesByMode ?? {})) if (holds(value, from.id)) v.setValueForMode(mode, swapValue(value, from.id, to.variable));
          tokens.push({ ...entry, ok: true });
        } catch (err) {
          tokens.push({ ...entry, ok: false, error: message(err) });
        }
      }
      for (const s of built.styles) {
        const entry = { kind: "style", id: s.id, name: s.name };
        try {
          if (!dryRun) await writeStyleTokens(s, from.id, to.variable);
          tokens.push({ ...entry, ok: true });
        } catch (err) {
          tokens.push({ ...entry, ok: false, error: message(err) });
        }
      }
    }

    const failures = items.filter((i) => !i.ok);
    const shown = [...failures, ...items.filter((i) => i.ok)].slice(0, ITEMS_SHOWN);
    const builtLeft = [...built.variables, ...built.styles].filter((t) => !tokens.some((x) => x.ok && x.id === t.id)).map((t) => String(t.name));
    const stays = {
      ...(left.outside ? { followComponentsOutsideScope: left.outside } : {}),
      ...(left.library ? { inLibraryInstances: left.library } : {}),
      ...(builtLeft.length ? { tokens: builtLeft.slice(0, 50) } : {}),
      ...(failures.length ? { failed: failures.length } : {}),
    };
    return {
      ...(dryRun ? { dryRun: true } : {}),
      from: describeToken(from),
      to: describeToken(to),
      scope: plan.scope,
      replacedIn: items.length - failures.length,
      ...(left.follows ? { followingTheirComponent: left.follows } : {}),
      items: shown,
      ...(items.length > shown.length ? { itemsOmitted: items.length - shown.length } : {}),
      ...(tokens.length ? { tokens } : {}),
      // Whether `from` may be deleted now: nothing in the scope still needs it.
      ...(Object.keys(stays).length ? { stillUsing: stays } : {}),
    };
  },
};

export const USAGE_OPS: Record<string, PluginOp> = { replace_usages: replaceUsages };
