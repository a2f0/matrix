/**
 * A closed schema for a public JSON summary: every object lists its exact keys
 * and every value its type, so a writer can refuse a summary that gained,
 * lost, or retyped a field before anything reaches a public site.
 */
export type Spec =
  | { readonly type: "string" | "integer" | "number" | "boolean"; readonly nullable?: boolean; readonly pattern?: RegExp }
  | { readonly type: "object"; readonly keys: Readonly<Record<string, Spec>>; readonly nullable?: boolean }
  | { readonly type: "array"; readonly items: Spec };

export const str = (pattern?: RegExp): Spec => ({ type: "string", pattern });
export const nullableStr = (pattern?: RegExp): Spec => ({ type: "string", pattern, nullable: true });
export const int: Spec = { type: "integer" };
export const nullableInt: Spec = { type: "integer", nullable: true };
export const num: Spec = { type: "number" };
export const nullableNum: Spec = { type: "number", nullable: true };
export const nullableBool: Spec = { type: "boolean", nullable: true };
export const obj = (keys: Record<string, Spec>): Spec => ({ type: "object", keys });
export const nullableObj = (keys: Record<string, Spec>): Spec => ({ type: "object", keys, nullable: true });
export const arr = (items: Spec): Spec => ({ type: "array", items });

/** A UTC calendar day. */
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A UTC instant as `Date.toISOString` or GitHub writes it. */
export const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** A GitHub repository's `owner/name`, neither part only dots. */
export const REPOSITORY = /^(?!\.+\/)[A-Za-z0-9_.-]+\/(?!\.+$)[A-Za-z0-9_.-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SCALAR_CHECKS: Record<"integer" | "number" | "boolean", [(value: unknown) => boolean, string]> = {
  integer: [value => Number.isSafeInteger(value), "an integer"],
  number: [value => typeof value === "number" && Number.isFinite(value), "a finite number"],
  boolean: [value => typeof value === "boolean", "a boolean"],
};

function scalarProblem(spec: Spec & { type: "string" | "integer" | "number" | "boolean" }, value: unknown): string | null {
  if (spec.type !== "string") {
    const [ok, expected] = SCALAR_CHECKS[spec.type];
    return ok(value) ? null : expected;
  }
  if (typeof value !== "string") return "a string";
  return spec.pattern && !spec.pattern.test(value) ? `a string matching ${spec.pattern}` : null;
}

function assertObject(spec: Spec & { type: "object" }, value: unknown, label: string): void {
  if (!isRecord(value)) throw new Error(`${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(spec.keys, key)) throw new Error(`Forbidden field '${label}.${key}'.`);
  }
  for (const [key, child] of Object.entries(spec.keys)) {
    if (!Object.hasOwn(value, key)) throw new Error(`Missing field '${label}.${key}'.`);
    assertMatches(child, value[key], `${label}.${key}`);
  }
}

/** Throw unless `value` has exactly the keys and types `spec` names, at every depth. */
export function assertMatches(spec: Spec, value: unknown, label = "root"): void {
  if (value === null && "nullable" in spec && spec.nullable) return;
  if (spec.type === "object") {
    assertObject(spec, value, label);
    return;
  }
  if (spec.type === "array") {
    if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
    for (const [index, item] of value.entries()) assertMatches(spec.items, item, `${label}[${index}]`);
    return;
  }
  const problem = scalarProblem(spec, value);
  if (problem) throw new Error(`${label} must be ${problem}.`);
}
