// figma_library_catalog { save }: what a library file publishes, with the keys
// another file imports it by. A plugin can import a library component or style
// by key but not list a library's (only its variables, figma_get_library_variables
// [C-107] [C-110]), so the list is taken once, in the library file itself. The
// server keeps it (src/server/tools/library-catalog.ts) and searches it.

import { BridgeError, ErrorCode } from "../shared/errors.js";
import { createPacer } from "./chunk.js";
import { componentsIn, readDefs } from "./ops/component.js";
import type { OpContext, PluginOp } from "./ops/index.js";
import { listStyles } from "./ops/tokens.js";
import { loadAllPages } from "./pages.js";
import { pagesOf, type FigmaLike } from "./read.js";
import type { NodeLikeW } from "./write.js";

type Any = Record<string, unknown>;
const api = () => (globalThis as unknown as { figma: FigmaLike & Any }).figma;

/** Whether another file can import it as it is now; undefined when Figma does not say. */
async function published(x: unknown): Promise<boolean | undefined> {
  const ask = (x as { getPublishStatusAsync?: () => Promise<string> } | null)?.getPublishStatusAsync;
  if (typeof ask !== "function") return undefined;
  try {
    return (await ask.call(x)) !== "UNPUBLISHED";
  } catch {
    return undefined;
  }
}

/** Properties as a caller sets them: a variant's options, or the type with a text's or a switch's default. */
function propertiesOf(n: NodeLikeW): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, d] of Object.entries(readDefs(n) as Record<string, { type: string; defaultValue?: unknown; variantOptions?: string[] }>)) {
    const name = key.split("#")[0]!;
    if (d.type === "VARIANT") out[name] = d.variantOptions ?? [];
    // An instance swap's default is an id of this file: it says nothing in another.
    else out[name] = d.type === "TEXT" || d.type === "BOOLEAN" ? `${d.type} = ${String(d.defaultValue)}` : d.type;
  }
  return out;
}

const libraryCatalog: PluginOp = {
  write: false,
  async run(ctx: OpContext) {
    await loadAllPages();
    const pages = pagesOf(api());
    const found: Array<{ node: NodeLikeW; page: string }> = [];
    for (const page of pages) {
      if (ctx.isCancelled()) throw new BridgeError(ErrorCode.CANCELLED, "Cancelled while listing the library.");
      for (const node of await componentsIn(page, ctx)) {
        // A set stands for its variants: figma_create_instance takes the set's key and a `variant`.
        if (node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET") continue;
        found.push({ node: node as unknown as NodeLikeW, page: page.name });
      }
      await ctx.yieldToHost();
    }
    const pacer = createPacer(found.length, { yieldToHost: ctx.yieldToHost, isCancelled: ctx.isCancelled, onProgress: (done, total) => ctx.progress(done, total, "components") });
    const components: Any[] = [];
    for (const { node, page } of found) {
      await pacer.tick();
      const n = node as unknown as Any;
      if (typeof n.key !== "string" || !n.key) continue;
      let properties: Record<string, string | string[]> = {};
      try {
        properties = propertiesOf(node);
      } catch {
        /* a set with conflicting variant names cannot report its properties */
      }
      const isPublished = await published(n);
      components.push({
        kind: node.type === "COMPONENT_SET" ? "component_set" : "component",
        key: n.key,
        name: node.name,
        page,
        ...(typeof n.description === "string" && n.description ? { description: n.description } : {}),
        ...(Object.keys(properties).length ? { properties } : {}),
        ...(isPublished === false ? { published: false } : {}),
      });
    }

    const styles: Any[] = [];
    let cursor: string | undefined;
    do {
      const part = (await listStyles({ ...ctx, params: { limit: 2000, ...(cursor ? { cursor } : {}) } })) as { styles: Record<string, Any[]>; nextCursor?: string };
      for (const [type, list] of Object.entries(part.styles)) {
        for (const s of list) {
          if (typeof s.key !== "string" || !s.key) continue;
          const isPublished = await published(await api().getStyleByIdAsync?.(s.id as string));
          styles.push({
            kind: "style", key: s.key, name: s.name, type, value: s.value,
            ...(s.description ? { description: s.description } : {}),
            ...(isPublished === false ? { published: false } : {}),
          });
        }
      }
      cursor = part.nextCursor;
    } while (cursor);
    return { library: (api().root as { name?: string } | undefined)?.name ?? "Library", components, styles };
  },
};

export const LIBRARY_CATALOG_OPS: Record<string, PluginOp> = { library_catalog: libraryCatalog };
