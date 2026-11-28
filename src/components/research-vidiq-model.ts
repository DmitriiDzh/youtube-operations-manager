// BL-278 stage 3 (VIDIQ_INTEGRATION_PLAN.md §5 stage 3): the pure parts of the Research tab's «vidIQ» sub-tab -- form fields from a
// tool's pinned JSON Schema, the arguments a form's values make, and the table a vidIQ answer shows as. No React, no server code: the
// schemas arrive from /api/vidiq/tools. Property names are vidIQ's technical identifiers (shown as they are, like code symbols).

export type VidiqFieldKind = "text" | "select" | "integer" | "number" | "boolean" | "list";

export type VidiqFormField = {
  name: string;
  kind: VidiqFieldKind;
  required: boolean;
  /** vidIQ's own description from the pinned schema (third-party text, shown as a hint). */
  description: string | null;
  options: string[];
  defaultValue: unknown;
};

/**
 * The dedicated forms (plan §5 stage 3): these four tools get their main fields first, in this order; every other property follows
 * in the generic order. Every other tool uses the generic form.
 */
export const VIDIQ_DEDICATED_FORMS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  vidiq_channel_search: ["query", "languages", "country", "minSubscribers", "maxSubscribers", "limit"],
  vidiq_similar_channels: ["channelId", "niche", "minSubscribers", "maxSubscribers", "limit"],
  vidiq_outliers: ["keyword", "seedVideoId", "channelIds", "contentType", "limit"],
  vidiq_keyword_research: ["mode", "keyword", "country", "limit"],
});

type JsonSchema = { type?: unknown; enum?: unknown; items?: unknown; description?: unknown; default?: unknown; anyOf?: unknown; properties?: unknown; required?: unknown };

function kindOf(schema: JsonSchema): VidiqFieldKind | null {
  if (Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === "string")) return "select";
  switch (schema.type) {
    case "string":
      return "text";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array": {
      const items = (schema.items ?? {}) as JsonSchema;
      return items.type === "string" || items.type === "integer" || items.type === "number" || Array.isArray(items.enum) ? "list" : null;
    }
    default:
      return null;
  }
}

/** The form's fields: one per property a simple input can carry (an object property is left out), `first` names in front. */
export function formFieldsOf(schema: Record<string, unknown>, first: readonly string[] = []): VidiqFormField[] {
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as unknown[]).filter((r): r is string => typeof r === "string") : []);
  const names = [...first.filter((n) => n in properties), ...Object.keys(properties).filter((n) => !first.includes(n))];
  const fields: VidiqFormField[] = [];
  for (const name of names) {
    if (name === "userGoal") continue;
    const property = properties[name] ?? {};
    const kind = kindOf(property);
    if (!kind) continue;
    fields.push({
      name,
      kind,
      required: required.has(name),
      description: typeof property.description === "string" ? property.description : null,
      options: kind === "select" ? (property.enum as string[]) : [],
      defaultValue: property.default,
    });
  }
  return fields;
}

/** A list field's text split into items (commas and new lines). */
function listItems(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * The arguments a form's values make: empty values dropped; integers and numbers typed (a value that is not a number is sent as typed,
 * so the pinned schema check refuses it with its own code); booleans from "true" / "false"; a list split on commas and new lines.
 */
export function argsFromForm(fields: VidiqFormField[], values: Record<string, string>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = (values[field.name] ?? "").trim();
    if (raw === "") continue;
    switch (field.kind) {
      case "integer":
      case "number": {
        const n = Number(raw);
        args[field.name] = Number.isFinite(n) && (field.kind === "number" || Number.isInteger(n)) ? n : raw;
        break;
      }
      case "boolean":
        if (raw === "true" || raw === "false") args[field.name] = raw === "true";
        break;
      case "list": {
        const items = listItems(raw);
        if (items.length > 0) args[field.name] = items;
        break;
      }
      default:
        args[field.name] = raw;
    }
  }
  return args;
}

export type VidiqResultTable = {
  /** Where the list sits in the answer (dotted path; "" = the answer itself is the list). */
  path: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  /** The column whose values are YouTube channel ids (UC + 22 characters): such rows offer «Добавить в список наблюдения». */
  channelIdColumn: string | null;
};

const CHANNEL_ID = /^UC[0-9A-Za-z_-]{22}$/;
const MAX_COLUMNS = 12;

const isScalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);

function firstObjectList(value: unknown, path: string, depth: number): { path: string; rows: Array<Record<string, unknown>> } | null {
  if (Array.isArray(value)) {
    const rows = value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item));
    return rows.length > 0 ? { path, rows } : null;
  }
  if (!value || typeof value !== "object" || depth > 3) return null;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const found = firstObjectList(child, path ? `${path}.${key}` : key, depth + 1);
    if (found) return found;
  }
  return null;
}

/** The first list of objects in a vidIQ answer as a table (scalar columns only, in first-seen order), or null when there is none. */
export function resultTableOf(data: unknown): VidiqResultTable | null {
  const found = firstObjectList(data, "", 0);
  if (!found) return null;
  const columns: string[] = [];
  for (const row of found.rows) {
    for (const [key, value] of Object.entries(row)) {
      if (!columns.includes(key) && isScalar(value) && value !== null) columns.push(key);
      else if (!columns.includes(key) && value === null && found.rows.some((r) => isScalar(r[key]) && r[key] !== null)) columns.push(key);
    }
  }
  const channelIdColumn = columns.find((column) => found.rows.some((row) => typeof row[column] === "string" && CHANNEL_ID.test(row[column] as string))) ?? null;
  return { path: found.path, columns: columns.slice(0, MAX_COLUMNS), rows: found.rows, channelIdColumn };
}

/** A cell's text: numbers as given, booleans and null as words the caller translates, long text cut. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.length > 160 ? `${value.slice(0, 157)}…` : value;
  return String(value);
}
