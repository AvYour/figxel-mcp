// figma_library_catalog: find a team library's component or style by name.
//
// The Plugin API imports library assets by key and lists only a library's
// variables [C-107] [C-110], so a file that has never used a component gives an
// agent no way to its key. One call in the library file saves what it
// publishes; from then on every file can search it. A catalog is a plain file
// in the export directory (libraries/<name>.json): the person's own folder on
// a hub, and something a teammate can be handed.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BridgeError, ErrorCode } from "../../shared/errors.js";
import type { Bridge } from "../bridge.js";
import { writeExport, type ExportRoots } from "../exports.js";
import { errorResult, okResult } from "../results.js";
import { readAnnotations } from "./annotations.js";
import { forwardTool, type Extra } from "./forward.js";
import { fitDescription } from "./params.js";

const FOLDER = "libraries";
export interface CatalogEntry {
  kind: "component" | "component_set" | "style";
  key: string;
  name: string;
  description?: string;
  published?: boolean;
  [k: string]: unknown;
}
export interface Catalog {
  library: string;
  savedAt: string;
  components: CatalogEntry[];
  styles: CatalogEntry[];
}

/** A file name any system takes, in whatever alphabet the library is named. */
export function catalogFile(library: string): string {
  const name = library.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[.\s-]+|[.\s-]+$/g, "").slice(0, 80);
  return `${name || "library"}.json`;
}

const isEntry = (e: unknown): e is CatalogEntry => !!e && typeof (e as CatalogEntry).key === "string" && typeof (e as CatalogEntry).name === "string";

/** The saved catalogs, and the files among them that hold none. */
export async function readCatalogs(roots: ExportRoots): Promise<{ catalogs: Array<Catalog & { path: string }>; unreadable: string[] }> {
  const dir = join(roots.exportDir, FOLDER);
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
  const catalogs: Array<Catalog & { path: string }> = [];
  const unreadable: string[] = [];
  for (const f of files) {
    const path = join(dir, f);
    try {
      const c = JSON.parse(await readFile(path, "utf8")) as Partial<Catalog>;
      if (typeof c.library !== "string" || !Array.isArray(c.components) || !Array.isArray(c.styles)) throw new Error("not a catalog");
      catalogs.push({ library: c.library, savedAt: String(c.savedAt ?? ""), components: c.components.filter(isEntry), styles: c.styles.filter(isEntry), path });
    } catch {
      unreadable.push(path);
    }
  }
  return { catalogs, unreadable };
}

/** 0 is best: the name itself, its start, its words, then only the description; null for no match. Every word has to be found. */
export function rank(e: CatalogEntry, query: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 3;
  const name = e.name.toLowerCase();
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  const words = q.split(/[\s/]+/).filter(Boolean);
  if (words.every((w) => name.includes(w))) return 2;
  const all = `${name} ${(e.description ?? "").toLowerCase()}`;
  return words.every((w) => all.includes(w)) ? 3 : null;
}

const CATALOG =
  "Find a team library's component or style by name, with the key that imports it: { query: \"button\" } searches the libraries saved so " +
  "far; { save: true }, run once with the library file itself open in Figma, saves one (again after it changes). Needed because a plugin " +
  "cannot list a library's components or styles, only its variables (figma_get_library_variables). Results: `kind`, `key`, `name`, " +
  "`properties` (a variant's options, a text's default), `description`, `library`. Place a component with figma_create_instance " +
  "{ componentKey } or { componentSetKey, variant }; bring in a style with figma_import_library_assets. `published: false` cannot be " +
  "imported yet. Components of the open file: figma_get_local_components. Changes nothing in Figma.";

async function save(bridge: Bridge, roots: ExportRoots, session: string | undefined, extra: Extra): Promise<CallToolResult> {
  return forwardTool(bridge, "library_catalog", {}, extra, {
    session,
    shape: async (data) => {
      const { library, components, styles } = data as Omit<Catalog, "savedAt">;
      if (!components.length && !styles.length) {
        throw new BridgeError(ErrorCode.INVALID_PARAM, `"${library}" defines no components or styles, so there is no library to save.`, {
          hint: "Open the library file in Figma, run the plugin there, and pass its name as `session`.",
        });
      }
      const catalog: Catalog = { library, savedAt: new Date().toISOString(), components, styles };
      const path = await writeExport(join(FOLDER, catalogFile(library)), Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, "utf8"), roots);
      const unpublished = [...components, ...styles].filter((e) => e.published === false).length;
      return okResult({
        library,
        path,
        components: components.length,
        styles: styles.length,
        ...(unpublished ? { unpublished, note: "Unpublished ones import nowhere until the library is published in Figma; save again after that." } : {}),
      });
    },
  });
}

async function search(roots: ExportRoots, args: { query?: string; library?: string; kind?: string; limit?: number }): Promise<CallToolResult> {
  const { catalogs, unreadable } = await readCatalogs(roots);
  const wantedLibrary = args.library?.trim().toLowerCase();
  const chosen = wantedLibrary ? catalogs.filter((c) => c.library.toLowerCase().includes(wantedLibrary)) : catalogs;
  if (!chosen.length) {
    throw new BridgeError(ErrorCode.INVALID_PARAM, catalogs.length ? `No saved library is named "${args.library}". Saved: ${catalogs.map((c) => c.library).join(", ")}.` : "No library is saved yet.", {
      hint: "Open the library file in Figma, run the plugin there, then call figma_library_catalog { save: true }.",
    });
  }
  const hits = chosen
    .flatMap((c) => [...(args.kind === "style" ? [] : c.components), ...(args.kind === "component" ? [] : c.styles)].map((e) => ({ e, library: c.library, r: rank(e, args.query ?? "") })))
    .filter((h): h is typeof h & { r: number } => h.r !== null)
    .sort((a, b) => a.r - b.r || a.e.name.localeCompare(b.e.name));
  const limit = args.limit ?? 30;
  return okResult({
    libraries: chosen.map((c) => ({ library: c.library, savedAt: c.savedAt, components: c.components.length, styles: c.styles.length })),
    total: hits.length,
    results: hits.slice(0, limit).map((h) => ({ ...h.e, library: h.library })),
    ...(hits.length > limit ? { note: `The first ${limit} of ${hits.length}; narrow \`query\` or raise \`limit\`.` } : {}),
    ...(unreadable.length ? { unreadable } : {}),
  });
}

export function registerLibraryCatalog(server: McpServer, bridge: Bridge, roots: ExportRoots, wanted: (op: string) => boolean): void {
  if (!wanted("library_catalog")) return;
  server.registerTool(
    "figma_library_catalog",
    {
      title: "Library catalog",
      description: fitDescription(CATALOG),
      inputSchema: {
        query: z.string().optional().describe('Words of the name or description, e.g. "button primary". Omit to list everything.'),
        library: z.string().optional().describe("Only the saved libraries whose name contains this."),
        kind: z.enum(["component", "style"]).optional().describe("Default both."),
        limit: z.number().int().min(1).max(200).optional().describe("Default 30."),
        save: z.boolean().optional().describe("true: save the open file's components and styles as a library instead of searching."),
        session: z.string().optional().describe("With `save`: the library file's name or sessionId, when more than one file is connected."),
      },
      annotations: readAnnotations("library_catalog"),
    },
    async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
      if (args.save === true) return save(bridge, roots, args.session as string | undefined, extra);
      try {
        return await search(roots, args);
      } catch (err) {
        return errorResult(err, { readOnly: true, unchanged: true });
      }
    },
  );
}
