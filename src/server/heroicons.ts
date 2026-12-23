// The bundled icon set, and finding an icon in it by what people call it.

import { fileURLToPath } from "node:url";
import { ICON_SETS, readHeroicons, type Heroicons, type IconSet } from "../../tools/heroicons.mjs";

declare const __HEROICONS__: Heroicons | undefined;

/** The set esbuild inlined, or undefined: referenced once, in a try, for the reasons skills.ts bundledTree gives. */
function bundled(): Heroicons | undefined {
  try {
    return __HEROICONS__;
  } catch {
    return undefined;
  }
}

let loaded: Heroicons | undefined;
/** The icons, read on first use: unbundled, that is over a thousand small files. */
export const heroicons = (): Heroicons => (loaded ??= bundled() ?? readHeroicons(fileURLToPath(new URL("../../node_modules/heroicons", import.meta.url))));

/** What people call things against what Heroicons calls them, the plainest first. */
export const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  account: ["user-circle", "user"], profile: ["user-circle", "user"], avatar: ["user-circle"], person: ["user"], people: ["users", "user-group"], team: ["user-group", "users"], customer: ["user"], members: ["users"],
  add: ["plus", "plus-circle"], new: ["plus"], create: ["plus"], remove: ["trash", "minus", "x-mark"], delete: ["trash"], bin: ["trash"], close: ["x-mark"], cancel: ["x-mark", "x-circle"], dismiss: ["x-mark"], clear: ["x-mark", "backspace"],
  search: ["magnifying-glass"], find: ["magnifying-glass"], zoom: ["magnifying-glass-plus"], filter: ["funnel", "adjustments-horizontal"], sort: ["arrows-up-down", "bars-arrow-down"], sliders: ["adjustments-horizontal"],
  edit: ["pencil", "pencil-square"], write: ["pencil-square"], compose: ["pencil-square"], settings: ["cog-6-tooth", "adjustments-horizontal"], gear: ["cog-6-tooth"], preferences: ["adjustments-horizontal", "cog-6-tooth"], tools: ["wrench-screwdriver"], repair: ["wrench-screwdriver"],
  menu: ["bars-3"], hamburger: ["bars-3"], more: ["ellipsis-horizontal", "ellipsis-vertical"], overflow: ["ellipsis-horizontal"], options: ["ellipsis-horizontal"], dropdown: ["chevron-down"], expand: ["chevron-down", "arrows-pointing-out"], collapse: ["chevron-up", "arrows-pointing-in"], fullscreen: ["arrows-pointing-out"],
  back: ["arrow-left", "chevron-left"], next: ["arrow-right", "chevron-right"], previous: ["arrow-left", "chevron-left"], forward: ["arrow-right", "forward"], external: ["arrow-top-right-on-square"], open: ["arrow-top-right-on-square", "folder-open"],
  house: ["home"], dashboard: ["squares-2x2", "chart-bar"], grid: ["squares-2x2"], apps: ["squares-2x2"], list: ["list-bullet"], table: ["table-cells"], columns: ["view-columns"], layers: ["square-3-stack-3d"], kanban: ["view-columns"],
  download: ["arrow-down-tray"], upload: ["arrow-up-tray"], import: ["arrow-down-tray"], export: ["arrow-up-tray"], save: ["bookmark", "arrow-down-tray"], archive: ["archive-box"], attach: ["paper-clip"], attachment: ["paper-clip"], copy: ["document-duplicate", "clipboard-document"], duplicate: ["document-duplicate"], paste: ["clipboard"],
  refresh: ["arrow-path"], reload: ["arrow-path"], sync: ["arrow-path"], loading: ["arrow-path"], retry: ["arrow-path"], undo: ["arrow-uturn-left"], redo: ["arrow-uturn-right"], history: ["clock"], recent: ["clock"],
  time: ["clock"], schedule: ["calendar-days", "clock"], date: ["calendar"], event: ["calendar-days"], booking: ["calendar-days"], deadline: ["clock"],
  mail: ["envelope"], email: ["envelope"], message: ["chat-bubble-left", "envelope"], chat: ["chat-bubble-left-right"], comment: ["chat-bubble-left-ellipsis"], conversation: ["chat-bubble-left-right"], send: ["paper-airplane"], call: ["phone"], contact: ["phone", "envelope"], notification: ["bell"], notifications: ["bell"], reminder: ["bell"], mute: ["speaker-x-mark", "bell-slash"], announcement: ["megaphone"],
  mobile: ["device-phone-mobile"], smartphone: ["device-phone-mobile"], tablet: ["device-tablet"], desktop: ["computer-desktop"], laptop: ["computer-desktop"], computer: ["computer-desktop"], print: ["printer"],
  location: ["map-pin"], address: ["map-pin"], place: ["map-pin"], pin: ["map-pin"], directions: ["map"], globe: ["globe-alt"], world: ["globe-alt"], website: ["globe-alt"], web: ["globe-alt"], translate: ["language"],
  image: ["photo"], picture: ["photo"], gallery: ["photo"], video: ["video-camera", "film"], movie: ["film"], music: ["musical-note"], volume: ["speaker-wave"], sound: ["speaker-wave"], record: ["microphone"], voice: ["microphone"],
  file: ["document"], page: ["document"], document: ["document-text"], notes: ["document-text"], report: ["document-chart-bar", "chart-bar"], invoice: ["document-currency-dollar", "receipt-percent"], receipt: ["receipt-percent", "receipt-refund"], article: ["newspaper"], news: ["newspaper"], book: ["book-open"], reading: ["book-open"], course: ["academic-cap"], education: ["academic-cap"], school: ["academic-cap"],
  cart: ["shopping-cart"], basket: ["shopping-bag"], shop: ["building-storefront", "shopping-bag"], store: ["building-storefront"], checkout: ["credit-card", "shopping-cart"], order: ["shopping-bag", "clipboard-document-list"], product: ["cube"], package: ["cube", "archive-box"], delivery: ["truck"], shipping: ["truck"], discount: ["percent-badge", "tag"], coupon: ["ticket", "receipt-percent"], price: ["tag", "currency-dollar"], label: ["tag"], present: ["gift"],
  pay: ["credit-card"], payment: ["credit-card"], card: ["credit-card"], money: ["banknotes", "currency-dollar"], cash: ["banknotes"], dollar: ["currency-dollar"], bank: ["building-library"], billing: ["credit-card"], balance: ["scale", "wallet"],
  company: ["building-office"], business: ["briefcase"], work: ["briefcase"], job: ["briefcase"], organization: ["building-office-2"], hotel: ["building-office-2"],
  login: ["arrow-right-end-on-rectangle"], signin: ["arrow-right-end-on-rectangle"], logout: ["arrow-right-start-on-rectangle"], signout: ["arrow-right-start-on-rectangle"], exit: ["arrow-right-start-on-rectangle"], password: ["key", "lock-closed"], lock: ["lock-closed"], unlock: ["lock-open"], secure: ["shield-check", "lock-closed"], security: ["shield-check"], privacy: ["shield-check", "eye-slash"], fingerprint: ["finger-print"],
  success: ["check-circle"], done: ["check", "check-circle"], complete: ["check-circle"], confirm: ["check"], tick: ["check"], verified: ["check-badge"], error: ["exclamation-circle", "x-circle"], failed: ["x-circle"], warning: ["exclamation-triangle"], alert: ["exclamation-triangle", "bell-alert"], info: ["information-circle"], about: ["information-circle"], help: ["question-mark-circle", "lifebuoy"], question: ["question-mark-circle"], support: ["lifebuoy"], blocked: ["no-symbol"], forbidden: ["no-symbol"],
  favorite: ["heart", "star"], favourite: ["heart", "star"], like: ["hand-thumb-up", "heart"], dislike: ["hand-thumb-down"], love: ["heart"], rating: ["star"], review: ["star"], award: ["trophy"], achievement: ["trophy"], flagged: ["flag"],
  show: ["eye"], view: ["eye"], visible: ["eye"], preview: ["eye"], hide: ["eye-slash"], hidden: ["eye-slash"], share: ["share"], url: ["link"], connect: ["link"], integration: ["puzzle-piece"], plugin: ["puzzle-piece"], extension: ["puzzle-piece"],
  chart: ["chart-bar"], graph: ["chart-bar", "presentation-chart-line"], analytics: ["chart-bar", "presentation-chart-line"], statistics: ["chart-bar"], trend: ["arrow-trending-up"], growth: ["arrow-trending-up"], decline: ["arrow-trending-down"], target: ["viewfinder-circle"], database: ["circle-stack"], hosting: ["server"], code: ["code-bracket"], developer: ["code-bracket"], terminal: ["command-line"], api: ["code-bracket-square"], bug: ["bug-ant"], chip: ["cpu-chip"], processor: ["cpu-chip"],
  ai: ["sparkles"], magic: ["sparkles"], generate: ["sparkles"], idea: ["light-bulb"], tip: ["light-bulb"], fast: ["bolt"], energy: ["bolt"], power: ["power", "bolt"], launch: ["rocket-launch"], science: ["beaker"], experiment: ["beaker"], birthday: ["cake"], hot: ["fire"], popular: ["fire"],
  dark: ["moon"], night: ["moon"], light: ["sun"], day: ["sun"], theme: ["swatch", "moon"], color: ["swatch", "paint-brush"], colour: ["swatch", "paint-brush"], design: ["paint-brush"], weather: ["cloud"], audio: ["speaker-wave"], podcast: ["microphone"], scan: ["qr-code", "viewfinder-circle"], id: ["identification"], drag: ["bars-2"], cut: ["scissors"], number: ["hashtag"],
};

export interface IconHit {
  name: string;
  /** The sets that have it: most have all four. */
  sets: IconSet[];
}

/** The sets that have an icon of exactly this name. */
export const setsOf = (name: string): IconSet[] => ICON_SETS.filter((s) => Object.hasOwn(heroicons().sets[s], name));

/** Icons by name or synonym, best first; `set` leaves out those it lacks. */
export function searchIcons(query: string, set?: IconSet): IconHit[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const phrase = words.join("-");
  const score = new Map<string, number>();
  const add = (name: string, n: number) => void score.set(name, Math.max(score.get(name) ?? 0, n));
  for (const word of new Set([words.join(""), ...words])) {
    if (Object.hasOwn(SYNONYMS, word)) SYNONYMS[word]!.forEach((name, i) => add(name, 90 - i));
  }
  for (const name of new Set(ICON_SETS.flatMap((s) => Object.keys(heroicons().sets[s])))) {
    if (name === phrase) add(name, 100);
    const parts = name.split("-");
    let n = 0;
    let all = words.length > 0;
    for (const w of words) {
      if (parts.includes(w)) n += 30;
      else if (w.length > 2 && parts.some((p) => p.startsWith(w))) n += 15;
      else all = false;
    }
    // The plainer icon has the shorter name: "bell" before "bell-snooze".
    if (n > 0) add(name, n / words.length + (all ? 20 : 0) - parts.length);
  }
  return [...score]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))
    .map(([name]) => ({ name, sets: setsOf(name) }))
    .filter((h) => !set || h.sets.includes(set));
}
