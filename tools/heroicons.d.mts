// Types for heroicons.mjs, which stays plain JavaScript so tools/build.mjs can run it without a compiler.

export type IconSet = "24/outline" | "24/solid" | "20/solid" | "16/solid";
export const ICON_SETS: readonly [IconSet, ...IconSet[]];

export interface Heroicons {
  version: string;
  /** Per set, icon name → the markup inside its <svg>. */
  sets: Record<IconSet, Record<string, string>>;
}

export function readHeroicons(dir: string): Heroicons;
export function iconSvg(data: Heroicons, set: IconSet, name: string): string;
