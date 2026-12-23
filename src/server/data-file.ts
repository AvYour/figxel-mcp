// Tables on disk: CSV and JSON files a tool reads rows from or writes them to.
// Reading follows the rule figma_import_image has: only files inside the
// export directory or BRIDGE_EXPORT_ROOTS (exports.ts).

import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { BridgeError, ErrorCode } from "../shared/errors.js";
import { resolveSavePath, type ExportRoots } from "./exports.js";

const MAX_DATA_BYTES = 10 * 1024 * 1024;
const invalid = (message: string, hint?: string) => new BridgeError(ErrorCode.INVALID_PARAM, message, hint ? { hint } : {});

/** CSV as RFC 4180 has it: a quoted field may hold separators, line breaks and doubled quotes. Blank lines are dropped. */
export function parseCsv(text: string, separator?: string): string[][] {
  const head = text.slice(0, text.search(/[\r\n]|$/));
  // A spreadsheet writes ";" where "," is the decimal mark, so the header line decides.
  const sep = separator ?? [",", ";", "\t"].reduce((best, c) => (head.split(c).length > head.split(best).length ? c : best));
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    rows.push(row);
    row = [];
    cell = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else cell += c;
  }
  if (quoted) throw invalid("The CSV has a quoted field that is never closed.");
  if (cell !== "" || row.length) endRow();
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

export function toCsv(rows: ReadonlyArray<readonly string[]>): string {
  const cell = (v: string) => (/[",;\t\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}

export type Row = Record<string, unknown>;

/** The rows of a CSV under its header line, as objects; a column with no name is left out. */
export function csvRows(text: string, separator?: string): Row[] {
  const [header, ...rows] = parseCsv(text, separator);
  if (!header) return [];
  const names = header.map((n) => n.trim());
  const twice = names.find((n, i) => n && names.indexOf(n) !== i);
  if (twice) throw invalid(`The CSV has two columns named "${twice}".`);
  return rows.map((r) => Object.fromEntries(names.map((n, i): [string, string] => [n, r[i] ?? ""]).filter(([n]) => n)));
}

/** A JSON list of objects, or an object holding exactly one such list ({ "items": [ … ] }). */
export function jsonRows(text: string, what: string): Row[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw invalid(`${what} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const lists = Object.entries(data).filter(([, v]) => Array.isArray(v));
    if (lists.length !== 1) throw invalid(`${what} must hold a list of objects${lists.length ? `; it holds several lists: ${lists.map(([k]) => k).join(", ")}` : ""}.`);
    data = lists[0]![1];
  }
  if (!Array.isArray(data) || data.some((r) => !r || typeof r !== "object" || Array.isArray(r))) throw invalid(`${what} must hold a list of objects, one per row.`);
  return data as Row[];
}

/** The text of a data file, its byte order mark dropped (spreadsheets write one). */
export async function readDataFile(path: string, roots: ExportRoots): Promise<{ file: string; ext: string; text: string }> {
  const file = await resolveSavePath(path, roots);
  const ext = extname(file).toLowerCase();
  if (![".csv", ".tsv", ".json"].includes(ext)) throw invalid(`\`path\` must be a .csv, .tsv or .json file: ${path}`);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw invalid(`No file at ${file}.`);
  if (info.size > MAX_DATA_BYTES) throw invalid(`${file} is ${Math.round(info.size / 1e6)} MB; the limit is 10 MB.`);
  return { file, ext, text: (await readFile(file, "utf8")).replace(/^\uFEFF/, "") };
}

export async function readRows(path: string, roots: ExportRoots): Promise<Row[]> {
  const { file, ext, text } = await readDataFile(path, roots);
  return ext === ".json" ? jsonRows(text, file) : csvRows(text, ext === ".tsv" ? "\t" : undefined);
}
