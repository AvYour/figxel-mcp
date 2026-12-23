// figma_fill_from_data: the rows of a CSV or JSON file, or of `data`, into
// copies of one card or row. The bridge reads the file (data-file.ts); the
// plugin repeats the layer and fills it (src/plugin/fill.ts).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BridgeError, ErrorCode } from "../../shared/errors.js";
import type { Bridge } from "../bridge.js";
import { jsonRows, readRows, type Row } from "../data-file.js";
import type { ExportRoots } from "../exports.js";
import { errorResult } from "../results.js";
import { writeAnnotations } from "./annotations.js";
import { WRITE_PARAMS } from "./create.js";
import { forwardTool, type Extra } from "./forward.js";
import { fitDescription } from "./params.js";

const FILL =
  "Repeat one card or row once per record and fill each copy with real data: a product grid, a table body, a list. Design the item once " +
  "(`nodeId`, best inside an auto-layout), name its layers after the columns, then give the rows as `path` (.csv, .tsv, .json) or `data`. A " +
  "column goes to the component property or text layer of its name, to where `mapping` sends it, or into {{column}} inside a text; a column " +
  "of true/false shows or hides its layer. Items already there with the item's name are filled first, so a second call updates the list; " +
  "ones beyond the data come back in `extra`, never deleted. At most 200 rows. Returns `filled` (column to layers), `unusedColumns` " +
  "and per-item results. Pictures: figma_import_image per item.";

/** `mapping` as sent, a JSON object of strings, or INVALID_PARAM. */
export function parseMapping(raw: string | undefined): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.values(value).some((v) => typeof v !== "string")) {
    throw new BridgeError(ErrorCode.INVALID_PARAM, '`mapping` must be a JSON object of layer name to column name, e.g. {"Title": "product_name"}.');
  }
  return value as Record<string, string>;
}

/** The rows a call names: a file's or its own, exactly one of them. */
export async function rowsOf(args: { path?: string; data?: string }, roots: ExportRoots): Promise<Row[]> {
  if ((args.path === undefined) === (args.data === undefined)) throw new BridgeError(ErrorCode.INVALID_PARAM, "Give the rows once: `path` or `data`.");
  return args.path !== undefined ? readRows(args.path, roots) : jsonRows(args.data!, "`data`");
}

export function registerFill(server: McpServer, bridge: Bridge, roots: ExportRoots, wanted: (op: string) => boolean): void {
  if (!wanted("fill_from_data")) return;
  server.registerTool(
    "figma_fill_from_data",
    {
      title: "Fill from data",
      description: fitDescription(FILL),
      inputSchema: {
        nodeId: z.string().describe("The card or row to repeat: node id or a Figma link. Not a main component; use an instance of it."),
        path: z.string().optional().describe("A .csv, .tsv or .json file inside the export directory or BRIDGE_EXPORT_ROOTS."),
        data: z.string().optional().describe('Or the rows as JSON: [{"Title": "Clay cup", "Price": "$24"}, …].'),
        mapping: z.string().optional().describe('JSON object, layer or property name to column, for names that differ: {"Title": "product_name"}.'),
        reuse: z.boolean().optional().describe("Fill the item's existing copies before adding more. Default true."),
        gap: z.number().min(0).max(10_000).optional().describe("px between copies when the parent has no auto-layout and there is only one item. Default 16."),
        ...WRITE_PARAMS,
      },
      annotations: writeAnnotations("fill_from_data"),
    },
    async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
      const idempotencyKey = args.idempotencyKey as string | undefined;
      let params: Record<string, unknown>;
      try {
        const { path, data, mapping, ...rest } = args as Record<string, unknown> & { path?: string; data?: string; mapping?: string };
        const map = parseMapping(mapping);
        params = { ...rest, records: await rowsOf({ ...(path !== undefined ? { path } : {}), ...(data !== undefined ? { data } : {}) }, roots), ...(map ? { mapping: map } : {}) };
      } catch (err) {
        return errorResult(err instanceof BridgeError ? err.withKey(idempotencyKey) : err, { unchanged: true });
      }
      return forwardTool(bridge, "fill_from_data", params, extra, { session: args.session as string | undefined, idempotencyKey });
    },
  );
}
