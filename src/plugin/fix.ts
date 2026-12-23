// figma_fix_findings: the findings of figma_check_layout that have one certain
// answer, applied. A raw colour that equals exactly one token meant for that
// use is bound to it; so are raw spacing and radius, and a text that is set
// exactly like one text style; a text that runs past its column wraps in it.
//
// Certain is the whole point. Two tokens of the same value is a decision
// ("surface" or "canvas"?), so it comes back in `undecided` with the options;
// a value no token has is only counted. What a token is meant for is read
// from its scopes, and from its name where the scopes allow everything.

import { BridgeError, ErrorCode } from "../shared/errors.js";
import { applyStyle, bindField, bindNodeField, fontsOf, type VariableLike } from "./bind.js";
import { childrenOf } from "./board-read.js";
import { beforeMutating } from "./guard.js";
import { insideInstance, isBriefNote, overSides, rect } from "./ops/check.js";
import type { OpContext, PluginOp } from "./ops/index.js";
import { ensureLoaded } from "./pages.js";
import { bool, byId, int, selectionOf, str, strList, type FigmaLike, type NodeLike } from "./read.js";
import { hexa, isAlias } from "./tokens.js";
import { applySizing, type NodeLikeW } from "./write.js";

type Any = Record<string, unknown>;
type Color = { r: number; g: number; b: number; a?: number };
interface Token extends VariableLike {
  scopes?: readonly string[];
  valuesByMode?: Record<string, unknown>;
  resolveForConsumer?(consumer: unknown): { value: unknown };
}
interface Style extends Any {
  id: string;
  name: string;
}

export const FIX_KINDS = ["unbound_color", "unbound_spacing", "unbound_radius", "unstyled_text", "text_overflow"] as const;
export type FixKind = (typeof FIX_KINDS)[number];

const api = () => (globalThis as unknown as { figma: FigmaLike & Any }).figma;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const AUTO_LAYOUT = new Set(["HORIZONTAL", "VERTICAL"]);
const FRAMES = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "SECTION", "SLIDE"]);
const near = (a: unknown, b: number) => typeof a === "number" && Math.abs(a - b) < 0.01;
const opaque = (v: unknown) => v === undefined || (typeof v === "number" && v >= 0.99);
const hexOf = (c: Color) => hexa({ r: c.r, g: c.g, b: c.b });
const unset = (v: unknown) => v === undefined || v === "";

// ── what a token is meant for ───────────────────────────────────────────────

type ColorUse = "text" | "stroke" | "frame" | "shape";
const COLOR_SCOPE: Record<ColorUse, string> = { text: "TEXT_FILL", stroke: "STROKE_COLOR", frame: "FRAME_FILL", shape: "SHAPE_FILL" };
/** A name says a role by a whole word of its path: "color/text/muted", "border-strong", "primary/on". */
const COLOR_ROLES: ReadonlyArray<[RegExp, readonly ColorUse[]]> = [
  [/(^|[/.-])icons?([/.-]|$)/i, ["shape", "stroke"]],
  [/(^|[/.-])(text|fg|foreground|content|on)([/.-]|$)/i, ["text"]],
  [/(^|[/.-])(border|stroke|outline|divider|ring)([/.-]|$)/i, ["stroke"]],
  [/(^|[/.-])(bg|background|surface|canvas)([/.-]|$)/i, ["frame", "shape"]],
];

function fitsColor(name: string, scopes: readonly string[] | undefined, use: ColorUse): boolean {
  const role = COLOR_ROLES.find(([re]) => re.test(name));
  if (role && !role[1].includes(use)) return false;
  if (!scopes || scopes.includes("ALL_SCOPES") || scopes.includes(COLOR_SCOPE[use])) return true;
  return use !== "stroke" && scopes.includes("ALL_FILLS");
}

/** A number says nothing by itself: 8 may be a gap, a radius or an icon size, so an unscoped token has to be named for it. */
function fitsNumber(fullName: string, scopes: readonly string[] | undefined, use: "gap" | "padding" | "radius"): boolean {
  if (use === "gap" && /padding|inset/i.test(fullName)) return false;
  if (use === "padding" && /(^|[/.-])(gap|gutter)([/.-]|$)/i.test(fullName)) return false;
  if (scopes?.length && !scopes.includes("ALL_SCOPES")) return scopes.includes(use === "radius" ? "CORNER_RADIUS" : "GAP");
  return (use === "radius" ? /radius|radii|corner|rounded/i : /spac(e|ing)|gap|padding|inset|gutter/i).test(fullName);
}

// ── the tokens of the file ──────────────────────────────────────────────────

class Tokens {
  private variables: Token[] = [];
  private paints: Style[] = [];
  private texts: Style[] = [];
  private collections = new Map<string, string>();
  private inferred = new Map<string, Token | null>();

  async load(): Promise<void> {
    const f = api();
    const vars = f.variables as Any | undefined;
    const list = async <T>(owner: unknown, read: unknown) => (typeof read === "function" ? ((await (read as () => Promise<T[]>).call(owner)) ?? []) : []);
    this.variables = await list<Token>(vars, vars?.getLocalVariablesAsync);
    for (const c of await list<{ id: string; name: string }>(vars, vars?.getLocalVariableCollectionsAsync)) this.collections.set(c.id, c.name);
    this.paints = await list<Style>(f, f.getLocalPaintStylesAsync);
    this.texts = await list<Style>(f, f.getLocalTextStylesAsync);
  }

  get none(): boolean {
    return !this.variables.length && !this.paints.length && !this.texts.length;
  }

  /** The local variables and, for a library's, the ones Figma infers for this very value. */
  private async candidates(type: string, aliases: unknown): Promise<Token[]> {
    const out = this.variables.filter((v) => v.resolvedType === type);
    for (const { id } of Array.isArray(aliases) ? (aliases as Array<{ id?: string }>) : []) {
      if (!id || out.some((v) => v.id === id)) continue;
      if (!this.inferred.has(id)) {
        const get = (api().variables as Any | undefined)?.getVariableByIdAsync as ((id: string) => Promise<Token | null>) | undefined;
        this.inferred.set(id, (await get?.call(api().variables, id).catch(() => null)) ?? null);
      }
      const v = this.inferred.get(id);
      if (v && v.resolvedType === type) out.push(v);
    }
    return out;
  }

  private shows(v: Token, node: NodeLike): unknown {
    try {
      return v.resolveForConsumer?.(node).value;
    } catch {
      return undefined; // an alias to a variable that is gone
    }
  }

  /** "accent/default" → "blue/500": a design uses the token with the meaning, not the raw one behind it. */
  private static front(matches: Token[]): Token[] {
    const behind = new Set<string>();
    for (const v of matches) for (const value of Object.values(v.valuesByMode ?? {})) if (isAlias(value)) behind.add(value.id);
    return matches.filter((v) => !behind.has(v.id));
  }

  async color(node: NodeLike, use: ColorUse, color: Color, aliases: unknown): Promise<Array<{ label: string; variable?: Token; style?: Style }>> {
    const hex = hexOf(color);
    const styles = this.paints.filter((s) => {
      const p = Array.isArray(s.paints) && s.paints.length === 1 ? (s.paints[0] as Any) : undefined;
      return p?.type === "SOLID" && opaque(p.opacity) && hexOf(p.color as Color) === hex && fitsColor(s.name, undefined, use);
    });
    // A style built on a variable stands for it.
    const styled = new Set(styles.map((s) => (((s.paints as Any[])[0]!.boundVariables as Any | undefined)?.color as { id?: string } | undefined)?.id));
    const variables = (await this.candidates("COLOR", aliases)).filter((v) => {
      const value = this.shows(v, node) as Color | undefined;
      return value && typeof value.r === "number" && opaque(value.a) && hexOf(value) === hex && fitsColor(v.name, v.scopes, use);
    });
    return [
      ...styles.map((style) => ({ label: `style "${style.name}"`, style })),
      ...Tokens.front(variables).filter((v) => !styled.has(v.id)).map((variable) => ({ label: `variable "${variable.name}"`, variable })),
    ];
  }

  async number(node: NodeLike, use: "gap" | "padding" | "radius", value: number, aliases: unknown): Promise<Token[]> {
    const all = await this.candidates("FLOAT", aliases);
    return Tokens.front(all.filter((v) => near(this.shows(v, node), value) && fitsNumber(`${this.collections.get(v.variableCollectionId ?? "") ?? ""}/${v.name}`, v.scopes, use)));
  }

  /** The text styles that would change nothing about how this text looks. */
  text(node: Any): Style[] {
    const unit = (v: unknown) => {
      const x = v as { unit?: string; value?: number } | undefined;
      return !x || x.unit === "AUTO" ? "AUTO" : Math.abs(x.value ?? 0) < 0.01 ? "0" : `${x.unit} ${Math.round((x.value ?? 0) * 10) / 10}`;
    };
    const look = (t: Any) => {
      const font = t.fontName as { family: string; style: string };
      return JSON.stringify([
        font.family, font.style, Math.round((t.fontSize as number) * 100) / 100, unit(t.lineHeight), unit(t.letterSpacing ?? { unit: "PIXELS", value: 0 }),
        t.textCase ?? "ORIGINAL", t.textDecoration ?? "NONE", t.paragraphSpacing ?? 0, t.paragraphIndent ?? 0,
      ]);
    };
    const mine = look(node);
    return this.texts.filter((s) => look(s) === mine);
  }
}

// ── one node ────────────────────────────────────────────────────────────────

interface Fix {
  kind: FixKind;
  change: string;
  apply(): Promise<void> | void;
}
interface Open {
  kind: FixKind;
  reason: string;
  options?: string[];
}
interface Found {
  fixes: Fix[];
  open: Open[];
  /** Raw values no token of the file has. */
  unmatched: number;
}

const listed = (v: unknown, i: number) => (Array.isArray(v) ? (v[i] as unknown) : undefined);

async function colors(n: NodeLike, a: Any, t: Tokens, out: Found): Promise<void> {
  const inferred = a.inferredVariables as Any | undefined;
  for (const [prop, styleKey, slot] of [["fills", "fillStyleId", "fill"], ["strokes", "strokeStyleId", "stroke"]] as const) {
    const list = a[prop];
    if (!Array.isArray(list) || !unset(a[styleKey])) continue;
    const use: ColorUse = slot === "stroke" ? "stroke" : n.type === "TEXT" ? "text" : FRAMES.has(n.type) ? "frame" : "shape";
    for (const [i, p] of (list as Any[]).entries()) {
      if (p.type !== "SOLID" || p.visible === false || (p.boundVariables as Any | undefined)?.color) continue;
      const what = `${slot} ${hexOf(p.color as Color)}`;
      // A see-through paint of a token's colour is another colour.
      const found = opaque(p.opacity) ? (await t.color(n, use, p.color as Color, listed(inferred?.[prop], i))).filter((c) => !c.style || list.length === 1) : [];
      const only = found[0];
      if (!only) out.unmatched++;
      else if (found.length > 1) out.open.push({ kind: "unbound_color", reason: `${what} equals several tokens.`, options: found.map((c) => c.label) });
      else {
        out.fixes.push({
          kind: "unbound_color",
          change: `${what} → ${only.label}`,
          apply: () => (only.variable ? bindNodeField(a as never, slot, only.variable, i) : applyStyle(a as never, only.style!.id, slot)),
        });
      }
    }
  }
}

async function numbers(n: NodeLike, a: Any, t: Tokens, kinds: ReadonlySet<FixKind>, out: Found): Promise<void> {
  const inferred = a.inferredVariables as Any | undefined;
  const bound = (a.boundVariables ?? {}) as Any;
  const one = async (kind: FixKind, use: "gap" | "padding" | "radius", fields: string[], bindAs: string[], value: number, aliases: unknown) => {
    const found = await t.number(n, use, value, aliases);
    const what = `${fields.join(", ")} ${value}`;
    if (!found.length) out.unmatched++;
    else if (found.length > 1) out.open.push({ kind, reason: `${what} equals several tokens.`, options: found.map((v) => `variable "${v.name}"`) });
    else out.fixes.push({ kind, change: `${what} → variable "${found[0]!.name}"`, apply: () => bindAs.forEach((f) => bindField(a as never, f, found[0]!)) });
  };
  if (kinds.has("unbound_spacing") && AUTO_LAYOUT.has(String(a.layoutMode))) {
    const raw = (k: string) => typeof a[k] === "number" && (a[k] as number) > 0 && !bound[k];
    // With space-between the gap is computed, not chosen.
    if (raw("itemSpacing") && a.primaryAxisAlignItems !== "SPACE_BETWEEN") {
      await one("unbound_spacing", "gap", ["itemSpacing"], ["itemSpacing"], a.itemSpacing as number, inferred?.itemSpacing);
    }
    const sides = new Map<number, string[]>();
    for (const k of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"]) if (raw(k)) sides.set(a[k] as number, [...(sides.get(a[k] as number) ?? []), k]);
    for (const [value, fields] of sides) await one("unbound_spacing", "padding", fields, fields, value, inferred?.[fields[0]!]);
  }
  if (kinds.has("unbound_radius") && typeof a.cornerRadius === "number" && a.cornerRadius > 0 && !bound.topLeftRadius && !bound.cornerRadius) {
    await one("unbound_radius", "radius", ["corner radius"], ["radius"], a.cornerRadius, inferred?.topLeftRadius ?? inferred?.cornerRadius);
  }
}

const TYPE_FIELDS = ["fontFamily", "fontSize", "fontStyle", "fontWeight", "lineHeight", "letterSpacing"];
function textStyle(a: Any, t: Tokens, out: Found): void {
  const bound = (a.boundVariables ?? {}) as Any;
  if (!unset(a.textStyleId) || TYPE_FIELDS.some((k) => bound[k])) return;
  // Several looks in one text is no one style.
  if (["fontName", "fontSize", "lineHeight", "letterSpacing", "textCase", "textDecoration"].some((k) => typeof a[k] === "symbol")) return;
  const found = t.text(a);
  if (!found.length) out.unmatched++;
  else if (found.length > 1) out.open.push({ kind: "unstyled_text", reason: "It is set exactly like several text styles.", options: found.map((s) => `style "${s.name}"`) });
  else {
    out.fixes.push({
      kind: "unstyled_text",
      change: `text → style "${found[0]!.name}"`,
      apply: async () => {
        for (const f of fontsOf(a)) await (api().loadFontAsync as (f: unknown) => Promise<void>)(f);
        await applyStyle(a as never, found[0]!.id, "text");
      },
    });
  }
}

/** A hugging text wider than its column never wraps [C-072]. In a column of a set width there is one width to give it: the column's. */
function overflow(n: NodeLike, a: Any, out: Found): void {
  const parent = n.parent as unknown as Any | null | undefined;
  if (a.textAutoResize !== "WIDTH_AND_HEIGHT" || !parent || parent.layoutMode !== "VERTICAL" || parent.layoutSizingHorizontal === "HUG" || a.layoutPositioning === "ABSOLUTE") return;
  const box = rect(a);
  const outer = rect(parent);
  const over = box && outer ? overSides(box, outer).filter((s) => /left|right/.test(s)) : [];
  if (!over.length) return;
  out.fixes.push({
    kind: "text_overflow",
    change: `ran ${over.join(", ")} past "${String(parent.name)}" → fills its width and wraps`,
    apply: async () => {
      for (const f of fontsOf(a)) await (api().loadFontAsync as (f: unknown) => Promise<void>)(f);
      applySizing(n as unknown as NodeLikeW, { horizontal: "FILL" });
    },
  });
}

// ── the op ──────────────────────────────────────────────────────────────────

const SHOWN = 100;

const fixFindings: PluginOp = {
  write: true,
  async run(ctx: OpContext) {
    const { roots, kinds, tokens } = await beforeMutating(async () => {
      const id = str(ctx.params, "nodeId");
      const ids = ctx.params.nodeIds === undefined ? undefined : strList(ctx.params, "nodeIds");
      if (ctx.params.nodeIds !== undefined && (!ids || ids.length > 100)) throw new BridgeError(ErrorCode.INVALID_PARAM, "`nodeIds` must list 1–100 node ids.");
      if (id && ids) throw new BridgeError(ErrorCode.INVALID_PARAM, "Pass `nodeId` or `nodeIds`, not both.");
      const asked = strList(ctx.params, "kinds");
      const wrong = asked?.find((k) => !(FIX_KINDS as readonly string[]).includes(k));
      if (wrong) throw new BridgeError(ErrorCode.INVALID_PARAM, `\`kinds\` lists any of: ${FIX_KINDS.join(", ")} (got "${wrong}").`);
      const roots: NodeLike[] = [];
      for (const one of ids ?? (id ? [id] : [])) roots.push(await byId(api(), one));
      if (!roots.length) roots.push(...selectionOf(api()));
      // A check may read the whole page for want of a scope; a write is told where.
      if (!roots.length) throw new BridgeError(ErrorCode.INVALID_PARAM, "Nothing is selected: pass `nodeId` or `nodeIds`.");
      for (const r of roots) await ensureLoaded(r as never);
      const tokens = new Tokens();
      await tokens.load();
      return { roots, kinds: new Set((asked ?? FIX_KINDS) as FixKind[]), tokens };
    });
    const dryRun = bool(ctx.params, "dryRun", false);
    const maxNodes = int(ctx.params, "maxNodes", 3000, 50000);

    const fixed: Any[] = [];
    const undecided: Any[] = [];
    const failed: Any[] = [];
    const counts: Partial<Record<FixKind, number>> = {};
    const touched = new Set<string>();
    const seen = new Set<string>();
    let unmatched = 0;
    let checked = 0;
    let truncated = false;
    const stack = [...roots].reverse();
    while (stack.length) {
      const n = stack.pop()!;
      const a = n as unknown as Any;
      if (seen.has(n.id) || a.visible === false || (!roots.includes(n) && isBriefNote(n, a))) continue;
      seen.add(n.id);
      if (++checked > maxNodes) {
        truncated = true;
        break;
      }
      if (checked % 100 === 0) {
        if (ctx.isCancelled()) break;
        await ctx.yieldToHost();
      }
      // An instance is its component's: fixed there, once, not on every copy of it.
      if (n.type === "INSTANCE" || insideInstance(n)) continue;
      const found: Found = { fixes: [], open: [], unmatched: 0 };
      if (n.type !== "PAGE") {
        if (n.type === "TEXT" && kinds.has("unstyled_text")) textStyle(a, tokens, found);
        if (kinds.has("unbound_color")) await colors(n, a, tokens, found);
        await numbers(n, a, tokens, kinds, found);
        if (n.type === "TEXT" && kinds.has("text_overflow")) overflow(n, a, found);
      }
      unmatched += found.unmatched;
      for (const o of found.open) undecided.push({ id: n.id, name: n.name, ...o });
      for (const f of found.fixes) {
        try {
          if (!dryRun) {
            await f.apply();
            touched.add(n.id);
          }
          counts[f.kind] = (counts[f.kind] ?? 0) + 1;
          fixed.push({ id: n.id, ok: true, name: n.name, kind: f.kind, change: f.change });
        } catch (err) {
          failed.push({ id: n.id, name: n.name, kind: f.kind, error: message(err) });
        }
      }
      const kids = childrenOf(n) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }
    if (!dryRun) ctx.touched?.([...touched]);
    return {
      ...(dryRun ? { dryRun: true } : {}),
      checked,
      ...(truncated ? { truncated: true, note: `Stopped after maxNodes=${maxNodes}; fix a smaller subtree.` } : {}),
      fixed: fixed.length,
      counts,
      items: fixed.slice(0, SHOWN),
      ...(fixed.length > SHOWN ? { itemsOmitted: fixed.length - SHOWN } : {}),
      ...(undecided.length ? { undecided: undecided.slice(0, SHOWN), ...(undecided.length > SHOWN ? { undecidedOmitted: undecided.length - SHOWN } : {}) } : {}),
      ...(failed.length ? { failed } : {}),
      ...(unmatched ? { unmatched, unmatchedNote: tokens.none ? "This file defines no styles or variables to bind to." : 'Raw values no token meant for that use has; figma_check_layout { audit: ["tokens"] } lists them.' } : {}),
    };
  },
};

export const FIX_OPS: Record<string, PluginOp> = { fix_findings: fixFindings };
