// What the plugin's export_tokens op returns and the bridge formats
// (src/plugin/ops/token-export.ts, src/server/token-format.ts): the file's
// variables and styles as structured values, because the one-line values
// figma_get_styles returns are for reading, not for building CSS from.

/** A length as Figma stores it: a text style's line height and letter spacing. */
export interface TokenLength {
  unit: string;
  value?: number;
}

/** A value of a variable in one mode, or a colour inside a style. */
export type TokenValue =
  | string
  | number
  | boolean
  /** Another variable, by id: one of `collections`, or one of `external`. */
  | { alias: string }
  /** A colour with a separate opacity (typings 1.141.0, VariableComposedColor): either part may be an alias. */
  | { color: TokenValue; opacity: TokenValue };

export interface TokenVariable {
  id: string;
  name: string;
  /** COLOR, FLOAT, STRING, BOOLEAN, or a type newer than this server. */
  type: string;
  scopes: string[];
  description?: string;
  /** The WEB code syntax, as the designer set it: "var(--bg-surface)". */
  web?: string;
  /** By mode name. A mode whose value this server cannot carry (a motion easing) is absent. */
  values: Record<string, TokenValue>;
}

export interface TokenCollection {
  id: string;
  name: string;
  defaultMode: string;
  modes: string[];
  variables: TokenVariable[];
}

/** A library variable a local one or a style points at: not exported, so its value is written out instead. */
export interface ExternalToken {
  name: string;
  collection: string | null;
  defaultMode: string;
  values: Record<string, TokenValue>;
}

export interface TokenShadow {
  inset: boolean;
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: TokenValue;
}

export interface TokenStyles {
  /** `color` is null when the style is not one visible solid paint; `why` then says what it is. */
  paint: Array<{ name: string; description?: string; color: TokenValue | null; why?: string }>;
  text: Array<{
    name: string;
    description?: string;
    family: string;
    /** Read from the font style's name: "Semi Bold Italic" is 600 and italic. */
    weight: number;
    italic: boolean;
    size: number;
    lineHeight: TokenLength;
    letterSpacing: TokenLength;
    textCase?: string;
    textDecoration?: string;
    /** The variables bound to its fields, as "fontSize" -> variable id; the values above are what they resolve to. */
    bound: Record<string, string>;
  }>;
  /** `shadows` holds the visible drop and inner shadows; `why` names what else the style has. */
  effect: Array<{ name: string; description?: string; shadows: TokenShadow[]; why?: string }>;
}

export interface TokenExport {
  fileName: string;
  collections: TokenCollection[];
  external: Record<string, ExternalToken>;
  styles: TokenStyles;
}
