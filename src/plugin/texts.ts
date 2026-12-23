// figma_import_texts: the texts of a design, edited or translated in a file,
// written back to the layers they came from. figma_scan_text_nodes { saveTo }
// writes that file; the server reads it (src/server/tools/texts.ts).
//
// A file is away for days while the design moves on, so three things are
// checked per text rather than assumed: the layer still holds text, the text
// in Figma is still the one the file started from, and the new one is not
// blank. What fails a check is listed and left alone.

import { BridgeError, ErrorCode } from "../shared/errors.js";
import { createPacer } from "./chunk.js";
import { beforeMutating } from "./guard.js";
import type { OpContext, PluginOp } from "./ops/index.js";
import { bool, byId, str, type FigmaLike, type NodeLike } from "./read.js";
import { tryGet } from "./safe.js";
import { loadTextFonts, textTarget, type CodeHolder, type FontLoader, type TextHolder, type TextTarget } from "./sublayer.js";

export interface TextRow {
  id: string;
  /** A table's cell: "r0c1" as the file has it, or "0,1" as figma_find_replace_text writes it. */
  cell?: string;
  text: string;
  /** The text the file was exported with; absent when the file does not say. */
  original?: string;
}

const api = () => (globalThis as unknown as { figma: FigmaLike & FontLoader }).figma;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
export const IMPORT_MAX_TEXTS = 5000;
const SHOWN = 100;
const cut = (s: string) => (s.length > 120 ? `${s.slice(0, 119)}…` : s);

/** Where `node` sits under `root`, as child positions; null when it is not inside. */
function pathIn(root: NodeLike, node: NodeLike): number[] | null {
  const path: number[] = [];
  for (let n: NodeLike = node; n.id !== root.id; ) {
    const parent = n.parent;
    const at = parent?.children?.findIndex((c) => c.id === n.id) ?? -1;
    if (!parent || at < 0) return null;
    path.unshift(at);
    n = parent;
  }
  return path;
}

function at(root: NodeLike, path: readonly number[]): NodeLike | null {
  let n: NodeLike | undefined = root;
  for (const i of path) n = n?.children?.[i];
  return n ?? null;
}

/** The text a row names on `node`, or why there is none. */
function targetOf(node: NodeLike, cell: string | undefined): TextTarget | string {
  if (cell === undefined || cell === "") return textTarget(node) ?? (node.type === "TABLE" ? "a table's text needs its `cell`" : `it is a ${node.type}, which holds no text`);
  const m = /^\s*r?(\d+)\s*[,c]\s*(\d+)\s*$/i.exec(cell);
  const table = node as unknown as { numRows?: number; numColumns?: number; cellAt?(r: number, c: number): unknown };
  if (!m || typeof table.cellAt !== "function") return m ? `it is a ${node.type}, which has no cells` : `its cell "${cell}" is not like "r0c1"`;
  const [r, c] = [Number(m[1]), Number(m[2])];
  if (r >= (table.numRows ?? 0) || c >= (table.numColumns ?? 0)) return `the table has no cell ${r},${c} any more`;
  const text = tryGet<TextHolder | null>(table.cellAt(r, c), "text");
  return text.ok && text.value ? { kind: "sublayer", owner: node, target: text.value } : `the text of cell ${r},${c} cannot be read`;
}

const importTexts: PluginOp = {
  write: true,
  async run(ctx: OpContext) {
    const dryRun = bool(ctx.params, "dryRun", false);
    const overwrite = bool(ctx.params, "overwrite", false);
    const { rows, from, into } = await beforeMutating(async () => {
      const raw = ctx.params.texts;
      if (!Array.isArray(raw) || !raw.length) throw new BridgeError(ErrorCode.INVALID_PARAM, "The file holds no texts to import.");
      if (raw.length > IMPORT_MAX_TEXTS) throw new BridgeError(ErrorCode.INVALID_PARAM, `The file holds ${raw.length} texts; one call takes at most ${IMPORT_MAX_TEXTS}.`);
      const fromId = str(ctx.params, "fromId");
      const intoId = str(ctx.params, "intoId");
      if ((fromId === undefined) !== (intoId === undefined)) {
        throw new BridgeError(ErrorCode.INVALID_PARAM, "`fromId` and `intoId` go together: the frame the file was exported from, and its copy.");
      }
      const from = fromId ? await byId(api(), fromId) : undefined;
      const into = intoId ? await byId(api(), intoId) : undefined;
      return { rows: raw as TextRow[], from, into };
    });

    const changed: Array<Record<string, unknown>> = [];
    const conflicts: Array<Record<string, unknown>> = [];
    const failed: Array<Record<string, unknown>> = [];
    let same = 0;
    let blank = 0;
    const pacer = createPacer(rows.length, { yieldToHost: ctx.yieldToHost, isCancelled: ctx.isCancelled, onProgress: (done, total) => ctx.progress(done, total, "importing texts") });
    const written: string[] = [];
    for (const row of rows) {
      await pacer.tick();
      const label = { id: row.id, ...(row.cell ? { cell: row.cell } : {}) };
      if (row.text.trim() === "") {
        blank++; // not translated yet; a text is emptied with figma_set_text
        continue;
      }
      let node: NodeLike | null = await api().getNodeByIdAsync(row.id).catch(() => null);
      if (node && from && into) {
        const path = pathIn(from, node);
        const twin = path ? at(into, path) : null;
        if (!path || !twin || twin.type !== node.type) {
          failed.push({ ...label, error: path ? `the copy has no ${node.type} at its place` : `it is not inside "${from.name}"` });
          continue;
        }
        node = twin;
      }
      const target = node ? targetOf(node, row.cell) : "it no longer exists";
      if (!node || typeof target === "string") {
        failed.push({ ...label, error: String(target) });
        continue;
      }
      const item = { ...label, id: node.id };
      const holder = target.target as TextHolder & CodeHolder;
      const current = target.kind === "code" ? holder.code : holder.characters;
      if (current === row.text) {
        same++;
        continue;
      }
      if (!overwrite && row.original !== undefined && row.original !== current) {
        conflicts.push({ ...item, inFigma: cut(current), inFile: cut(row.text) });
        continue;
      }
      try {
        const mixed = target.kind !== "code" && ["fontName", "fontSize", "fills"].some((f) => typeof (holder as unknown as Record<string, unknown>)[f] === "symbol");
        if (!dryRun) {
          if (target.kind === "code") holder.code = row.text;
          else {
            await loadTextFonts(target, api());
            holder.characters = row.text;
          }
          written.push(node.id);
        }
        changed.push({ ...item, ok: true, from: cut(current), to: cut(row.text), ...(mixed ? { flattened: true } : {}) });
      } catch (err) {
        failed.push({ ...item, error: message(err) });
      }
    }
    if (!dryRun) ctx.touched?.(written);
    const flattened = changed.filter((c) => c.flattened).length;
    return {
      ...(dryRun ? { dryRun: true } : {}),
      changed: changed.length,
      unchanged: same,
      ...(blank ? { blank } : {}),
      items: changed.slice(0, SHOWN),
      ...(changed.length > SHOWN ? { itemsOmitted: changed.length - SHOWN } : {}),
      ...(conflicts.length ? { conflicts, conflictsNote: "These were changed in Figma after the file was exported, so they were left as they are. Settle each one, or pass overwrite: true to take the file's." } : {}),
      ...(failed.length ? { failed } : {}),
      ...(flattened ? { flattenedNote: `${flattened} text(s) held more than one style and now have their first character's; restyle parts with figma_set_text_range.` } : {}),
    };
  },
};

export const TEXTS_OPS: Record<string, PluginOp> = { import_texts: importTexts };
