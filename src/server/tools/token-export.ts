// figma_export_tokens — the file's variables and styles as a file the code
// uses: CSS custom properties, a Tailwind CSS v4 theme, or design-token JSON.
//
// figma_get_variable_defs already reads every value, and an agent could type
// the CSS out of it. That costs the whole token set twice in the context (once
// read, once written) and a mistyped hex is invisible. Here the values go from
// Figma to the file without passing through the model.
//
// The file is replaced on the next export, so it must be one this tool wrote:
// a stylesheet someone wrote by hand is refused unless `overwrite` says so.

import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BridgeError, ErrorCode } from "../../shared/errors.js";
import type { TokenExport } from "../../shared/token-export.js";
import type { Bridge } from "../bridge.js";
import { resolveSavePath, writeExport, type ExportRoots } from "../exports.js";
import { errorResult, okResult } from "../results.js";
import { checkModeSelector, DEFAULT_MODE_SELECTOR, formatTokens, GENERATED_MARK, TOKEN_FORMATS, type TokenFormat } from "../token-format.js";
import { readAnnotations } from "./annotations.js";
import { forwardTool, type Extra } from "./forward.js";
import { fitDescription } from "./params.js";

/** Above this the text goes to a file even without `saveTo`: about 15,000 tokens of context. */
export const INLINE_TOKENS_LIMIT = 60_000;
const SKIPPED_SHOWN = 30;

const EXPORT_TOKENS =
  "Write the file's design tokens for code, without copying values by hand: every local variable and its modes, and the paint, text " +
  "and effect styles, as `css` (custom properties; each other mode is a [data-theme] block; text styles are classes), `tailwind` " +
  "(a Tailwind CSS v4 @theme) or `json` (Design Tokens Community Group format). Aliases stay references; the WEB codeSyntax set in " +
  "Figma is the name used. `saveTo` writes the file under figma_export_node's rules; without it the text comes back. A re-run replaces " +
  "its own file; a file it did not write is refused unless `overwrite`. Library tokens are exported from the library's own file. " +
  "Read `skipped`: what could not become a token. To look at tokens, use figma_get_variable_defs.";

/** The format a call asks for, from `format` or the file's extension; the two must agree. */
export function tokenFormat(format: string | undefined, saveTo: string | undefined): TokenFormat {
  const ext = saveTo === undefined ? undefined : extname(saveTo.trim()).toLowerCase();
  if (ext !== undefined && ext !== ".css" && ext !== ".json") {
    throw new BridgeError(ErrorCode.INVALID_PARAM, `\`saveTo\` must end in .css or .json: ${saveTo}`);
  }
  const chosen = (format as TokenFormat | undefined) ?? (ext === ".json" ? "json" : "css");
  if (ext !== undefined && (chosen === "json") !== (ext === ".json")) {
    throw new BridgeError(ErrorCode.INVALID_PARAM, `\`format\` "${chosen}" is written to a ${chosen === "json" ? ".json" : ".css"} file, not ${ext}.`);
  }
  return chosen;
}

/** Refuses a target that holds something this tool did not write. */
export async function checkReplaceable(target: string, overwrite: boolean): Promise<void> {
  if (overwrite) return;
  let current: string;
  try {
    current = await readFile(target, "utf8");
  } catch {
    return; // no such file; anything else that is wrong with it, the write itself reports
  }
  if (current.trim() === "" || current.slice(0, 400).includes(GENERATED_MARK)) return;
  throw new BridgeError(ErrorCode.INVALID_PARAM, `${target} exists and was not written by figma_export_tokens.`, {
    hint: "Choose another file and import it from this one, or pass overwrite: true when the user wants it replaced.",
  });
}

export function registerTokenExport(server: McpServer, bridge: Bridge, roots: ExportRoots, wanted: (op: string) => boolean): void {
  if (!wanted("export_tokens")) return;
  server.registerTool(
    "figma_export_tokens",
    {
      title: "Export tokens",
      description: fitDescription(EXPORT_TOKENS),
      inputSchema: {
        format: z.enum(TOKEN_FORMATS).optional().describe("Default: from the `saveTo` extension, else css."),
        saveTo: z.string().optional().describe('Target file, .css or .json, e.g. "/repo/src/styles/tokens.css".'),
        collections: z.array(z.string()).min(1).max(100).optional().describe("Only these variable collections, by name or id. References to the others are written out as values."),
        includeStyles: z.boolean().optional().describe("Also write paint, text and effect styles. Default true."),
        modeSelector: z
          .string()
          .optional()
          .describe(`CSS selector of the modes after a collection's default; {mode} and {collection} become their names. Default ${DEFAULT_MODE_SELECTOR}; ".{mode}" for class="dark".`),
        overwrite: z.boolean().optional().describe("Replace an existing file this tool did not write. Default false."),
        session: z.string().optional().describe("Optional sessionId or file name, to pick a Figma file when more than one is connected."),
      },
      annotations: readAnnotations("export_tokens"),
    },
    async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
      const saveTo = args.saveTo as string | undefined;
      const overwrite = args.overwrite === true;
      let format: TokenFormat;
      let modeSelector: string;
      try {
        // Refused before Figma is asked, as the other export tools do.
        if (saveTo !== undefined) await checkReplaceable(await resolveSavePath(saveTo, roots), overwrite);
        format = tokenFormat(args.format as string | undefined, saveTo);
        modeSelector = checkModeSelector((args.modeSelector as string | undefined) ?? DEFAULT_MODE_SELECTOR);
      } catch (err) {
        return errorResult(err, { readOnly: true, unchanged: true });
      }
      return forwardTool(bridge, "export_tokens", {}, extra, {
        session: args.session as string | undefined,
        shape: async (data) => {
          const { text, skipped, notes, ...counts } = formatTokens(data as TokenExport, {
            format,
            modeSelector,
            styles: args.includeStyles !== false,
            ...(args.collections ? { collections: args.collections as string[] } : {}),
          });
          const bytes = Buffer.from(text, "utf8");
          const meta = {
            format,
            bytes: bytes.length,
            ...counts,
            ...(skipped.length ? { skipped: skipped.slice(0, SKIPPED_SHOWN), ...(skipped.length > SKIPPED_SHOWN ? { skippedTotal: skipped.length } : {}) } : {}),
            ...(notes.length ? { notes } : {}),
          };
          if (saveTo === undefined && bytes.length <= INLINE_TOKENS_LIMIT) {
            return { content: [{ type: "text", text: JSON.stringify(meta) }, { type: "text", text }] };
          }
          const path = await writeExport(saveTo ?? `tokens${format === "tailwind" ? ".tailwind" : ""}.${format === "json" ? "json" : "css"}`, bytes, roots);
          return okResult({ ...meta, path, ...(saveTo === undefined ? { note: "too long to return inline, so written to a file" } : {}) });
        },
      });
    },
  );
}
