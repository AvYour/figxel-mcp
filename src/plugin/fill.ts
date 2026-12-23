// figma_fill_from_data: one card or row, repeated once per record and filled.
//
// The agent designs one item and names its layers; the rows come from a file.
// Typing twelve products through figma_set_text is dozens of calls, and the
// copies drift apart. The rules:
//
//   - A column goes to the component property or text layer with its name
//     (case, spaces and punctuation aside), or where `mapping` sends it; a text
//     may also hold {{column}} inside a sentence.
//   - A column of nothing but true and false shows or hides the layer it names.
//   - The copies that are already there are filled first, so running it again
//     with new data updates the list instead of doubling it. Copies beyond the
//     data are named in `extra`, never deleted.

import { BridgeError, ErrorCode } from "../shared/errors.js";
import { fontsOf } from "./bind.js";
import { createPacer } from "./chunk.js";
import { beforeMutating } from "./guard.js";
import { resolvePropertyKey } from "./ops/component.js";
import type { OpContext, PluginOp } from "./ops/index.js";
import { bool, byId, reqStr, type FigmaLike, type NodeLike } from "./read.js";
import type { NodeLikeW } from "./write.js";

type Any = Record<string, unknown>;
type Row = Record<string, unknown>;
interface Item extends NodeLikeW {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  clone?(): Item;
}
const api = () => (globalThis as unknown as { figma: FigmaLike & { loadFontAsync(f: { family: string; style: string }): Promise<void> } }).figma;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const FILL_MAX_ROWS = 200;
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** "Unit price", "unit_price" and "UnitPrice" are one name. ASCII marks and spaces go, rather than \p{L} stay: the sandbox targets ES2017. */
const plain = (s: string) => s.toLowerCase().replace(/[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\xbf\u2000-\u206f]+/g, "");
/** The names between {{ and }} in a text. */
function placeholders(text: string): string[] {
  const out: string[] = [];
  text.replace(PLACEHOLDER, (whole, name: string) => (out.push(name), whole));
  return out;
}
const shown = (key: string) => key.split("#")[0]!;

// ── the places in an item ───────────────────────────────────────────────────

type Slot =
  | { kind: "text"; name: string; node: Any; template?: string }
  | { kind: "layer"; name: string; node: Any }
  | { kind: "property"; name: string; node: Any; type: string };

function slotsIn(item: NodeLike): Slot[] {
  const out: Slot[] = [];
  const stack: NodeLike[] = [item];
  while (stack.length) {
    const node = stack.pop()!;
    const n = node as unknown as Any;
    if (node.type === "INSTANCE") {
      const props = (n.componentProperties ?? {}) as Record<string, { type: string }>;
      for (const [key, p] of Object.entries(props)) out.push({ kind: "property", name: shown(key), node: n, type: p.type });
    }
    if (node.type === "TEXT") {
      const chars = String(n.characters ?? "");
      out.push({ kind: "text", name: node.name, node: n, ...(chars.search(PLACEHOLDER) >= 0 ? { template: chars } : {}) });
    } else if (node !== item) out.push({ kind: "layer", name: node.name, node: n });
    for (const c of [...(node.children ?? [])].reverse()) stack.push(c);
  }
  return out;
}

// ── which column goes where ─────────────────────────────────────────────────

const asText = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
/** Only a plain true or false hides a layer: a 0 beside the layer "Stock" is a number. */
const flag = (v: unknown) => (v === true || v === "true" || v === "TRUE" ? true : v === false || v === "false" || v === "FALSE" ? false : undefined);
function yes(v: unknown): boolean | undefined {
  const s = asText(v).trim().toLowerCase();
  return ["true", "yes", "y", "1"].includes(s) ? true : ["false", "no", "n", "0", ""].includes(s) ? false : undefined;
}

interface Columns {
  names: string[];
  /** Layer or property name → column, as the caller gave it. */
  mapping: Record<string, string>;
  /** Columns that hold nothing but true and false. */
  flags: ReadonlySet<string>;
}

type Step = { slot: Slot; column?: string };

function planFor(slots: readonly Slot[], c: Columns): Step[] {
  const spoken = new Set(Object.values(c.mapping));
  const columnFor = (slot: Slot) => c.mapping[slot.name] ?? (plain(slot.name) ? c.names.find((n) => !spoken.has(n) && plain(n) === plain(slot.name)) : undefined);
  const plan: Step[] = [];
  // A property and the text layer that shows it often share a name; the property is the one to set.
  const byProperty = new Set<string>();
  for (const slot of slots) {
    const column = slot.kind === "property" ? columnFor(slot) : undefined;
    if (column === undefined) continue;
    byProperty.add(column);
    plan.push({ slot, column });
  }
  const written = new Set<string>();
  for (const slot of slots) {
    if (slot.kind !== "text") continue;
    const column = columnFor(slot);
    if (slot.template) plan.push({ slot });
    else if (column !== undefined && !byProperty.has(column) && !c.flags.has(column)) {
      written.add(column);
      plan.push({ slot, column });
    }
  }
  for (const slot of slots) {
    if (slot.kind === "property" || (slot.kind === "text" && slot.template)) continue;
    const column = columnFor(slot);
    if (column !== undefined && c.flags.has(column) && !byProperty.has(column) && !written.has(column)) plan.push({ slot: { kind: "layer", name: slot.name, node: slot.node }, column });
  }
  return plan;
}

/** The columns a plan uses, {{…}} included, each with the layers it goes to. */
function usedBy(plan: readonly Step[], names: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (column: string, layer: string) => {
    const list = (out[column] ??= []);
    if (!list.includes(layer)) list.push(layer);
  };
  for (const { slot, column } of plan) {
    if (column !== undefined) add(column, slot.name);
    else if (slot.kind === "text") for (const name of placeholders(slot.template!)) {
      const hit = names.find((n) => plain(n) === plain(name));
      if (hit) add(hit, slot.name);
    }
  }
  return out;
}

// ── writing one item ────────────────────────────────────────────────────────

async function writeText(node: Any, value: string): Promise<void> {
  if (node.characters === value) return;
  for (const f of fontsOf(node)) await api().loadFontAsync(f);
  node.characters = value;
}

async function fillItem(item: NodeLike, record: Row, columns: Columns): Promise<string[]> {
  const problems: string[] = [];
  const properties = new Map<Any, Record<string, string | boolean>>();
  for (const { slot, column } of planFor(slotsIn(item), columns)) {
    try {
      if (column === undefined) {
        const template = (slot as { template: string }).template;
        await writeText(slot.node, template.replace(PLACEHOLDER, (whole, name: string) => {
          const hit = columns.names.find((n) => plain(n) === plain(name));
          return hit === undefined ? whole : asText(record[hit]);
        }));
        continue;
      }
      const value = record[column];
      if (slot.kind === "text") await writeText(slot.node, asText(value));
      else if (slot.kind === "layer") {
        const visible = flag(value);
        if (visible !== undefined) slot.node.visible = visible;
      } else {
        const on = slot.type === "BOOLEAN" ? yes(value) : undefined;
        if (slot.type === "BOOLEAN" && on === undefined) throw new Error(`"${asText(value)}" is not true or false`);
        if (slot.type === "SLOT") throw new Error("a slot takes layers, not a value");
        const key = resolvePropertyKey(slot.node.componentProperties as Record<string, { type: string }>, slot.name);
        if (!key) throw new Error("two properties have this name");
        properties.set(slot.node, { ...properties.get(slot.node), [key]: slot.type === "BOOLEAN" ? on! : asText(value) });
      }
    } catch (err) {
      problems.push(`${slot.name}: ${message(err)}`);
    }
  }
  // Last: another variant can replace the layers inside, and with them the texts just read.
  for (const [node, values] of properties) {
    try {
      const texts = slotsIn(node as unknown as NodeLike).filter((s) => s.kind === "text");
      for (const t of texts) for (const f of fontsOf(t.node)) await api().loadFontAsync(f);
      (node.setProperties as (v: Any) => void).call(node, values);
    } catch (err) {
      problems.push(`${String(node.name)}: ${message(err)}`);
    }
  }
  return problems;
}

// ── the op ──────────────────────────────────────────────────────────────────

function readRecords(raw: unknown): Row[] {
  if (!Array.isArray(raw) || !raw.length || raw.some((r) => !r || typeof r !== "object" || Array.isArray(r))) {
    throw new BridgeError(ErrorCode.INVALID_PARAM, "The data holds no rows: it needs a list of objects, one per item.");
  }
  if (raw.length > FILL_MAX_ROWS) {
    throw new BridgeError(ErrorCode.INVALID_PARAM, `The data has ${raw.length} rows; one call fills at most ${FILL_MAX_ROWS}.`, { hint: "A design rarely needs them all: fill as many as the screen shows." });
  }
  return raw as Row[];
}

const fillFromData: PluginOp = {
  write: true,
  async run(ctx: OpContext) {
    const p = await beforeMutating(async () => {
      const records = readRecords(ctx.params.records);
      const item = (await byId(api(), reqStr(ctx.params, "nodeId"))) as unknown as Item;
      const parent = item.parent as Item | null | undefined;
      if (item.id.startsWith("I")) {
        throw new BridgeError(ErrorCode.INVALID_PARAM, `"${item.name}" is inside an instance, where Figma adds no layers.`, { hint: "Repeat the instance itself, or build the list in the main component." });
      }
      if (item.type === "COMPONENT" || item.type === "COMPONENT_SET") {
        throw new BridgeError(ErrorCode.INVALID_PARAM, `"${item.name}" is a ${item.type}: its copies would be new components.`, { hint: "Place an instance of it with figma_create_instance and repeat that." });
      }
      if (!parent || typeof item.clone !== "function" || typeof parent.insertChild !== "function") {
        throw new BridgeError(ErrorCode.INVALID_PARAM, `A ${item.type} cannot be repeated; pass the card or row itself.`);
      }
      const names = [...new Set(records.flatMap((r) => Object.keys(r)))];
      const mapping = (ctx.params.mapping ?? {}) as Record<string, string>;
      const slots = slotsIn(item as unknown as NodeLike);
      const layers = [...new Set(slots.map((s) => s.name))];
      const list = (xs: string[]) => xs.slice(0, 40).join(", ") || "none";
      for (const [layer, column] of Object.entries(mapping)) {
        if (!layers.includes(layer)) throw new BridgeError(ErrorCode.INVALID_PARAM, `\`mapping\`: "${item.name}" has no layer or property named "${layer}".`, { hint: `It has: ${list(layers)}.` });
        if (!names.includes(column)) throw new BridgeError(ErrorCode.INVALID_PARAM, `\`mapping\`: the data has no column "${column}".`, { hint: `Columns: ${list(names)}.` });
      }
      const flags = new Set(names.filter((n) => {
        const values = records.map((r) => r[n]).filter((v) => v !== undefined && v !== null && v !== "");
        return values.length > 0 && values.every((v) => flag(v) !== undefined);
      }));
      const columns: Columns = { names, mapping, flags };
      const filled = usedBy(planFor(slots, columns), names);
      if (!Object.keys(filled).length) {
        throw new BridgeError(ErrorCode.INVALID_PARAM, `No column matches a layer of "${item.name}". Columns: ${list(names)}. Layers: ${list(layers)}.`, {
          hint: 'Name the layers after the columns (figma_rename_node), write {{column}} in a text, or pass `mapping`: {"<layer>": "<column>"}.',
        });
      }
      // The item itself, then the copies after it, in layer order.
      const copies = bool(ctx.params, "reuse", true)
        ? (parent.children ?? []).filter((n) => n.id !== item.id && n.type === item.type && n.name === item.name)
        : [];
      return { records, item, parent, columns, filled, layers, existing: [item, ...(copies as Item[])] };
    });
    const { records, item, parent, columns, filled, layers, existing } = p;

    const items = existing.slice(0, records.length);
    const extra = existing.slice(records.length);
    const created: string[] = [];
    // Outside an auto-layout the copies continue the step of the last two, or stack downwards.
    const placed = typeof (parent as unknown as Any).layoutMode !== "string" || (parent as unknown as Any).layoutMode === "NONE";
    const gap = typeof ctx.params.gap === "number" ? ctx.params.gap : 16;
    const last = items[items.length - 1]!;
    const before = items[items.length - 2];
    const step = before ? { x: (last.x ?? 0) - (before.x ?? 0), y: (last.y ?? 0) - (before.y ?? 0) } : { x: 0, y: (item.height ?? 0) + gap };
    const pacer = createPacer(records.length * 2, { yieldToHost: ctx.yieldToHost, isCancelled: ctx.isCancelled, onProgress: (done, total) => ctx.progress(done, total, "filling") });
    try {
      // Every copy before any text: the item still holds its {{placeholders}}.
      while (items.length < records.length) {
        const from = items[items.length - 1]!;
        const copy = item.clone!();
        created.push(copy.id);
        parent.insertChild!((parent.children ?? []).findIndex((c) => c.id === from.id) + 1, copy);
        if (placed) {
          copy.x = (from.x ?? 0) + step.x;
          copy.y = (from.y ?? 0) + step.y;
        }
        items.push(copy);
        await pacer.tick();
      }
    } catch (err) {
      throw new BridgeError(err instanceof BridgeError ? err.code : ErrorCode.INTERNAL, `Stopped after ${created.length} copies: ${message(err)}`, {
        hint: "No text was filled in. figma_undo_step takes the copies away again.",
        partial: { created },
      });
    }

    const results: Array<Record<string, unknown>> = [];
    for (const [i, node] of items.entries()) {
      const problems = await fillItem(node as unknown as NodeLike, records[i]!, columns);
      results.push({ id: node.id, ok: problems.length === 0, ...(problems.length ? { error: problems.join("; ") } : {}) });
      await pacer.tick();
    }
    const unused = columns.names.filter((n) => !filled[n]);
    return {
      rows: items.length,
      added: created.length,
      filled,
      ...(unused.length ? { unusedColumns: unused, layers } : {}),
      items: results,
      ...(extra.length ? { extra: extra.map((n) => n.id), note: `${extra.length} more item(s) named "${item.name}" are left as they were: remove them with figma_delete_nodes if the list should end here.` } : {}),
    };
  },
};

export const FILL_OPS: Record<string, PluginOp> = { fill_from_data: fillFromData };
