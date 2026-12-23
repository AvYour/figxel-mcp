// The texts of a design as a file: figma_scan_text_nodes { saveTo } writes
// them, a person or a translator edits them, figma_import_texts brings them
// back. The file is a table with one text per row; `id` (and `cell` for a
// table's cells) says where it belongs, so the rows may be sorted and columns
// added, one per language.
//
// The CSV has to survive a spreadsheet: "12:3" opens as a time and "0,1" as a
// number, so ids are written "#12:3" and cells "r0c1", and a byte order mark
// says the file is UTF-8. Both forms are read back.

import { access } from "node:fs/promises";
import { extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BridgeError, ErrorCode } from "../../shared/errors.js";
import type { Bridge } from "../bridge.js";
import { jsonRows, readRows, toCsv, type Row } from "../data-file.js";
import { resolveSavePath, writeExport, type ExportRoots } from "../exports.js";
import { toNodeId } from "../figma-url.js";
import { errorResult, okResult } from "../results.js";
import { writeAnnotations } from "./annotations.js";
import { WRITE_PARAMS } from "./create.js";
import { addressCall, forwardTool, type Extra } from "./forward.js";
import { fitDescription } from "./params.js";

const invalid = (message: string, hint?: string) => new BridgeError(ErrorCode.INVALID_PARAM, message, hint ? { hint } : {});

interface ScanPage {
  scope?: { id?: string; name?: string };
  nodes?: Array<{ id: string; name: string; type: string; characters: string; cell?: { row: number; column: number } }>;
  nextCursor?: string;
}

/** The scan's texts as rows: blank ones left out, `cell` only where a table is among them. */
export function textRows(nodes: NonNullable<ScanPage["nodes"]>): Array<Record<string, string>> {
  const texts = nodes.filter((n) => n.characters.trim() !== "");
  const cells = texts.some((n) => n.cell);
  return texts.map((n) => ({ id: `#${n.id}`, ...(cells ? { cell: n.cell ? `r${n.cell.row}c${n.cell.column}` : "" } : {}), layer: n.name, text: n.characters }));
}

/** figma_scan_text_nodes with `saveTo`: every page of the scan, written as one file. */
export async function saveTexts(bridge: Bridge, roots: ExportRoots, args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> {
  const { saveTo, overwrite, limit: _limit, cursor, session, ...rest } = args as Record<string, unknown> & { saveTo: string; session?: string };
  let addressed: Awaited<ReturnType<typeof addressCall>>;
  let json: boolean;
  try {
    const ext = extname(saveTo.trim()).toLowerCase();
    if (ext !== ".csv" && ext !== ".json") throw invalid(`\`saveTo\` must end in .csv or .json: ${saveTo}`);
    json = ext === ".json";
    if (cursor !== undefined) throw invalid("`saveTo` writes every text of the scope, so it takes no `cursor`.");
    const target = await resolveSavePath(saveTo, roots);
    // An export of the same name may hold a translator's work by now.
    if (overwrite !== true && (await access(target).then(() => true, () => false))) {
      throw invalid(`${target} already exists.`, "It may hold edits: choose another name, or pass overwrite: true.");
    }
    addressed = await addressCall(bridge, "scan_text_nodes", rest, session);
  } catch (err) {
    return errorResult(err, { readOnly: true, unchanged: true });
  }
  // As given, not as addressed: forwardTool addresses it again and keeps the warning about a link.
  return forwardTool(bridge, "scan_text_nodes", { ...rest, limit: 5000 }, extra, {
    session,
    shape: async (first) => {
      let page = first as ScanPage;
      const scope = page.scope;
      const nodes = [...(page.nodes ?? [])];
      while (page.nextCursor) {
        // The scope by its id: the selection may be another one by now.
        page = (await bridge.request("scan_text_nodes", { ...addressed.params, limit: 5000, ...(scope?.id ? { nodeId: scope.id } : {}), cursor: page.nextCursor }, {
          ...(addressed.session !== undefined ? { session: addressed.session } : {}),
          signal: extra.signal,
        })) as ScanPage;
        nodes.push(...(page.nodes ?? []));
      }
      const rows = textRows(nodes);
      if (!rows.length) throw invalid("There is no text in this scope to write.");
      const names = Object.keys(rows[0]!);
      const text = json ? `${JSON.stringify(rows, null, 2)}\n` : `\uFEFF${toCsv([names, ...rows.map((r) => names.map((n) => r[n]!))])}`;
      const path = await writeExport(saveTo, Buffer.from(text, "utf8"), roots);
      return okResult({
        path,
        texts: rows.length,
        columns: names,
        ...(scope ? { scope } : {}),
        next: "Edit `text`, or add a column per language beside it; then figma_import_texts { path, column }.",
      });
    },
  });
}

/** The rows to import: `id`, `cell` and the text of `column`; `text` is the original when another column is read. */
export function importRows(rows: readonly Row[], column: string | undefined): Array<{ id: string; cell?: string; text: string; original?: string }> {
  const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const pick = column ?? "text";
  if (!rows.length) throw invalid("The file holds no rows.");
  if (!names.includes("id")) throw invalid("The file has no `id` column, so its texts cannot be told apart.", "Export it with figma_scan_text_nodes { saveTo } and keep that column.");
  if (!names.includes(pick)) throw invalid(`The file has no column "${pick}".`, `It has: ${names.join(", ")}.`);
  const said = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  return rows
    .filter((r) => said(r.id).trim() !== "")
    .map((r) => ({
      id: said(r.id).trim().replace(/^#/, ""),
      ...(said(r.cell) ? { cell: said(r.cell) } : {}),
      // A spreadsheet saves line breaks its own way; Figma's are \n.
      text: said(r[pick]).replace(/\r\n?/g, "\n"),
      ...(pick !== "text" && names.includes("text") ? { original: said(r.text).replace(/\r\n?/g, "\n") } : {}),
    }));
}

const IMPORT =
  "Write edited or translated texts back to the layers they came from. The file is what figma_scan_text_nodes { saveTo } wrote: a row per " +
  "text with its `id`. `column` picks the column to read: one added beside `text`, e.g. \"de\" or \"edited\", or \"text\" itself (default) when " +
  "it was edited in place. With a column of its own, `text` is the original, and a text changed in Figma since comes back in `conflicts` " +
  "instead of being overwritten; in place that cannot be told, so look at a `dryRun` first. Blank cells are skipped. For a translated version beside the original, figma_clone_node the frame and pass `fromId` (the original) and " +
  "`intoId` (the copy): the texts go to the same places in the copy. Afterwards look for overflow: figma_check_layout. Results: `items`, " +
  "`conflicts`, `failed`.";

export function registerTexts(server: McpServer, bridge: Bridge, roots: ExportRoots, wanted: (op: string) => boolean): void {
  if (!wanted("import_texts")) return;
  server.registerTool(
    "figma_import_texts",
    {
      title: "Import texts",
      description: fitDescription(IMPORT),
      inputSchema: {
        path: z.string().optional().describe("The .csv, .tsv or .json file, inside the export directory or BRIDGE_EXPORT_ROOTS."),
        data: z.string().optional().describe('Or the rows as JSON: [{"id": "12:3", "text": "Buy now"}, …].'),
        column: z.string().optional().describe('Column that holds the new texts. Default "text".'),
        fromId: z.string().optional().describe("With `intoId`: the frame the file was exported from."),
        intoId: z.string().optional().describe("With `fromId`: a copy of that frame, which gets the texts instead."),
        overwrite: z.boolean().optional().describe("Also write texts that changed in Figma since the export. Default false."),
        dryRun: z.boolean().optional().describe("List what would change without changing it. Default false."),
        ...WRITE_PARAMS,
      },
      annotations: writeAnnotations("import_texts"),
    },
    async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
      const idempotencyKey = args.idempotencyKey as string | undefined;
      let params: Record<string, unknown>;
      try {
        const { path, data, column, ...rest } = args as Record<string, unknown> & { path?: string; data?: string; column?: string };
        if ((path === undefined) === (data === undefined)) throw invalid("Give the texts once: `path` or `data`.");
        const rows = path !== undefined ? await readRows(path, roots) : jsonRows(data!, "`data`");
        params = { ...rest, texts: importRows(rows, column) };
        // forwardTool converts only the id keys it knows: a pasted layer link or "12-34" here becomes "12:34".
        for (const k of ["fromId", "intoId"]) if (typeof params[k] === "string") params[k] = toNodeId(params[k] as string, k).id;
      } catch (err) {
        return errorResult(err instanceof BridgeError ? err.withKey(idempotencyKey) : err, { unchanged: true });
      }
      return forwardTool(bridge, "import_texts", params, extra, { session: args.session as string | undefined, idempotencyKey });
    },
  );
}
