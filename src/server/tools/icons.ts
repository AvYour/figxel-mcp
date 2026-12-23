// Icons by name (role quality plan W8): figma_search_icons answers from the
// bundled Heroicons, figma_insert_icon sends the drawing to the plugin, which
// keeps one component per icon and places instances (src/plugin/insert-icon.ts).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ICON_SETS, iconSvg, type IconSet } from "../../../tools/heroicons.mjs";
import { BridgeError, ErrorCode } from "../../shared/errors.js";
import type { Bridge } from "../bridge.js";
import { heroicons, searchIcons, setsOf } from "../heroicons.js";
import { errorResult, okResult } from "../results.js";
import { readAnnotations, writeAnnotations } from "./annotations.js";
import { WRITE_PARAMS } from "./create.js";
import { forwardTool, type Extra } from "./forward.js";
import { fitDescription, hexColor } from "./params.js";

const SEARCH =
  "Find an icon in Heroicons (MIT, bundled) by name or by what it means: \"trash\", \"settings\", \"log out\". Returns names, best first, each " +
  "with the sets that have it: 24/outline, 24/solid, 20/solid, 16/solid. Place one with figma_insert_icon. When the product's code or its " +
  "Figma file has an icon set of its own, use that one instead (figma_import_svg, or its components). Never reaches Figma.";

const INSERT =
  "Place a Heroicons icon by name (figma_search_icons finds it). The first use of an icon makes a component on the file's \"Icons\" page; every " +
  "use, that one too, is an instance, so one change reaches them all. It lands at its native size: `set` 24/outline (default) at rest, " +
  "24/solid for the active or selected one, 20/solid and 16/solid where it is small, since outline exists only at 24 px. Never scale it. " +
  "`colorVariable` binds its colour to a token; without it or `color` it is black. `index` puts it before a label in an auto-layout. " +
  "Returns the instance's `id`, `componentId`, `vectorIds`, and `created` with what was new. Your own SVG: figma_import_svg.";

/** The drawing a call names, or INVALID_PARAM with the names or sets there are. */
export function iconFor(name: string, set: IconSet): { name: string; svg: string } {
  const own = name.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const elsewhere = setsOf(own);
  if (elsewhere.includes(set)) return { name: own, svg: iconSvg(heroicons(), set, own) };
  if (elsewhere.length) throw new BridgeError(ErrorCode.INVALID_PARAM, `Heroicons has "${own}" in ${elsewhere.join(", ")}, not in ${set}.`);
  const near = searchIcons(name, set).slice(0, 6).map((h) => h.name);
  throw new BridgeError(ErrorCode.INVALID_PARAM, `Heroicons has no icon named "${name}".`, {
    hint: near.length ? `Nearest: ${near.join(", ")}.` : "figma_search_icons finds one by what it means.",
  });
}

export function registerIcons(server: McpServer, bridge: Bridge, wanted: (op: string) => boolean): void {
  const setParam = z.enum(ICON_SETS as [IconSet, ...IconSet[]]);
  if (wanted("search_icons")) {
    server.registerTool(
      "figma_search_icons",
      {
        title: "Search icons",
        description: fitDescription(SEARCH),
        inputSchema: {
          query: z.string().min(1).describe('A name or a meaning, e.g. "shopping cart", "warning".'),
          set: setParam.optional().describe("Only icons this set has."),
          limit: z.number().int().min(1).max(100).optional().describe("Default 12."),
        },
        annotations: readAnnotations("search_icons"),
      },
      async (args: { query: string; set?: IconSet | undefined; limit?: number | undefined }): Promise<CallToolResult> => {
        const hits = searchIcons(args.query, args.set);
        return okResult({
          library: `Heroicons ${heroicons().version}`,
          total: hits.length,
          icons: hits.slice(0, args.limit ?? 12),
          ...(hits.length ? {} : { note: "Nothing by that name or meaning. Try the object itself (\"truck\") rather than the idea (\"logistics\")." }),
        });
      },
    );
  }
  if (!wanted("insert_icon")) return;
  server.registerTool(
    "figma_insert_icon",
    {
      title: "Insert icon",
      description: fitDescription(INSERT),
      inputSchema: {
        name: z.string().min(1).describe('The Heroicons name, e.g. "magnifying-glass".'),
        set: setParam.optional().describe('Size and style. Default "24/outline".'),
        parentId: z.string().optional().describe("The frame to put it in: node id or a Figma link. Default the current page."),
        index: z.number().int().min(0).optional().describe("Position among the parent's children; 0 is first. Default last."),
        x: z.number().optional(),
        y: z.number().optional(),
        color: hexColor.optional(),
        colorVariable: z.string().optional().describe('A COLOR variable name or id, e.g. "color/icon/default". Not with `color`.'),
        ...WRITE_PARAMS,
      },
      annotations: writeAnnotations("insert_icon"),
    },
    async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
      const idempotencyKey = args.idempotencyKey as string | undefined;
      let params: Record<string, unknown>;
      try {
        const set = (args.set as IconSet | undefined) ?? "24/outline";
        params = { ...args, ...iconFor(args.name as string, set), set, version: heroicons().version };
      } catch (err) {
        return errorResult(err instanceof BridgeError ? err.withKey(idempotencyKey) : err, { unchanged: true });
      }
      return forwardTool(bridge, "insert_icon", params, extra, { session: args.session as string | undefined, idempotencyKey });
    },
  );
}
