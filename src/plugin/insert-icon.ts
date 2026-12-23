// figma_insert_icon: an icon as designers keep them, one component per icon
// and an instance wherever it is used (role quality plan W8).
//
// The components live in one frame, "Heroicons", on a page named "Icons": the
// file's own when it has one, else a new one, else (Figma refuses a page, as
// a plan's page limit does) beside the work on the current page. Which
// component holds which icon is written on the document, so an icon is found
// again wherever a person moved it, and a deleted one is simply drawn anew.

import { BridgeError, ErrorCode } from "../shared/errors.js";
import { beforeMutating } from "./guard.js";
import { recolourIds, variablePaint } from "./ops/assets.js";
import type { OpContext, PluginOp } from "./ops/index.js";
import { emptySpot } from "./ops/storyboard.js";
import { ensureLoaded } from "./pages.js";
import { reqStr, str } from "./read.js";
import { apiHas } from "./safe.js";
import { append, num, parentFor, parseColor, type FigmaWrite, type NodeLikeW } from "./write.js";

type Any = Record<string, unknown>;
interface FigmaIcons extends FigmaWrite {
  createNodeFromSvg?(svg: string): NodeLikeW;
  createComponentFromNode?(node: NodeLikeW): NodeLikeW;
  root: NodeLikeW & { getPluginData?(key: string): string; setPluginData?(key: string, value: string): void };
}
const api = () => (globalThis as unknown as { figma: FigmaIcons }).figma;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const PAGE = "Icons";
const FRAME = "Heroicons";
/** On the document: { frame, icons: { "24/outline/bell": componentId } }. */
const KEY = "figxel.icons";
interface Kept {
  frame?: string;
  icons: Record<string, string>;
}

function kept(): Kept {
  try {
    const v = JSON.parse(api().root.getPluginData?.(KEY) || "{}") as Partial<Kept>;
    return { ...(typeof v.frame === "string" ? { frame: v.frame } : {}), icons: v.icons && typeof v.icons === "object" ? v.icons : {} };
  } catch {
    return { icons: {} };
  }
}

/** The node an id names while it still is one of `type`; a deleted layer may answer with `removed`. */
async function still(id: string | undefined, type: string): Promise<NodeLikeW | null> {
  const n = id ? await api().getNodeByIdAsync(id).catch(() => null) : null;
  return n && n.type === type && (n as unknown as Any).removed !== true ? n : null;
}

/** The frame the icon components stand in; what had to be made for it is pushed onto `made`. */
async function shelf(frameId: string | undefined, made: NodeLikeW[]): Promise<NodeLikeW> {
  const figma = api();
  const known = await still(frameId, "FRAME");
  if (known) return known;
  let page = (figma.root.children ?? []).find((p) => p.name.trim().toLowerCase() === PAGE.toLowerCase());
  if (!page) {
    try {
      page = figma.createPage!();
      page.name = PAGE;
      made.push(page);
    } catch {
      page = figma.currentPage;
    }
  }
  await ensureLoaded(page as never);
  const spot = emptySpot(page);
  const frame = figma.createFrame();
  made.push(frame);
  frame.name = FRAME;
  page.appendChild!(frame);
  Object.assign(frame, { layoutMode: "HORIZONTAL", layoutWrap: "WRAP", itemSpacing: 24, counterAxisSpacing: 24, paddingTop: 24, paddingRight: 24, paddingBottom: 24, paddingLeft: 24 });
  (frame as unknown as { resize(w: number, h: number): void }).resize(480, 72);
  Object.assign(frame, { layoutSizingHorizontal: "FIXED", layoutSizingVertical: "HUG", x: spot.x, y: spot.y });
  return frame;
}

const insertIcon: PluginOp = {
  write: true,
  async run(ctx: OpContext) {
    const figma = api();
    const { name, set, svg, parent, paint, index } = await beforeMutating(async () => {
      const name = reqStr(ctx.params, "name");
      const set = reqStr(ctx.params, "set");
      const svg = reqStr(ctx.params, "svg");
      if (!apiHas("createNodeFromSvg") || !apiHas("createComponentFromNode")) {
        throw new BridgeError(ErrorCode.UNSUPPORTED, "This editor type has no components to keep icons in; figma_import_svg places a drawing.");
      }
      const colorVariable = str(ctx.params, "colorVariable");
      if (ctx.params.color !== undefined && colorVariable) throw new BridgeError(ErrorCode.INVALID_PARAM, "Give `color` or `colorVariable`, not both.");
      const parent = await parentFor(figma, str(ctx.params, "parentId"));
      const paint = colorVariable ? await variablePaint(figma as never, colorVariable) : ctx.params.color !== undefined ? parseColor(ctx.params.color, "color") : undefined;
      const index = num(ctx.params, "index");
      if (index !== undefined && index > (parent.children ?? []).length) {
        throw new BridgeError(ErrorCode.INVALID_PARAM, `\`index\` ${index} is past the end: "${parent.name}" has ${(parent.children ?? []).length} children.`);
      }
      return { name, set, svg, parent, paint, index };
    });

    const store = kept();
    const id = `${set}/${name}`;
    const made: NodeLikeW[] = [];
    try {
      let component = await still(store.icons[id], "COMPONENT");
      const isNew = !component;
      if (!component) {
        const frame = await shelf(store.frame, made);
        component = figma.createComponentFromNode!(figma.createNodeFromSvg!(svg));
        made.push(component);
        component.name = `${FRAME} / ${set.replace("/", " ")} / ${name}`;
        (component as unknown as Any).description = `Heroicons ${str(ctx.params, "version") ?? ""}, ${set}`.replace(" ,", ",");
        frame.appendChild!(component);
        store.frame = frame.id;
      }
      const instance = (component as unknown as { createInstance(): NodeLikeW }).createInstance();
      made.push(instance);
      instance.name = `Icon / ${name}`;
      if (index === undefined) append(parent, instance);
      else parent.insertChild!(index, instance);
      const at = instance as unknown as { x: number; y: number };
      for (const axis of ["x", "y"] as const) {
        const v = num(ctx.params, axis);
        if (v !== undefined) at[axis] = v;
      }
      // The drawing inside it: a paint on the instance itself would be a box behind the icon.
      const vectorIds = recolourIds({ children: instance.children }, paint);
      if (isNew) {
        store.icons[id] = component.id;
        // Without it the next use draws the icon again: worse, not wrong.
        try {
          figma.root.setPluginData?.(KEY, JSON.stringify(store));
        } catch {
          /* over the 100 kB a key holds, or an editor without it */
        }
      }
      ctx.touched?.(made.map((n) => n.id));
      return {
        id: instance.id, name: instance.name, type: instance.type, icon: name, set, componentId: component.id, vectorIds,
        ...(made.length > 1 ? { created: made.map((n) => ({ id: n.id, name: n.name, type: n.type })) } : {}),
      };
    } catch (err) {
      for (const n of made.reverse()) {
        try {
          n.remove?.();
        } catch {
          /* gone with its parent already */
        }
      }
      if (err instanceof BridgeError) throw new BridgeError(err.code, err.message, { ...(err.hint ? { hint: err.hint } : {}), partial: { created: [] } });
      throw new BridgeError(ErrorCode.INTERNAL, `Figma refused the icon: ${message(err)}`, { hint: "Nothing was left behind.", partial: { created: [] } });
    }
  },
};

export const INSERT_ICON_OPS: Record<string, PluginOp> = { insert_icon: insertIcon };
