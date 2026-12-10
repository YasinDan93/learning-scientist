import { types } from "node:util";

declare const sha256Brand: unique symbol;
export type Sha256Digest =
  `sha256:${string}` & { readonly [sha256Brand]: true };

function fail(): never { throw new Error("shared.invalid_canonical_value"); }

export function compareUnicodeCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = a[index]!.codePointAt(0)! - b[index]!.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function descriptor(value: object, key: PropertyKey): PropertyDescriptor {
  const result = Object.getOwnPropertyDescriptor(value, key);
  return result === undefined ? fail() : result;
}

function dataValue(value: object, key: PropertyKey): unknown {
  const item = descriptor(value, key);
  if (item.get !== undefined || item.set !== undefined) fail();
  return item.value;
}

function ownStringKeys(value: object): readonly string[] {
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string")) fail();
  return keys as readonly string[];
}

function serializeArray(value: readonly unknown[], ancestors: Set<object>): string {
  const objectValue = value as object;
  const lengthValue = dataValue(objectValue, "length");
  if (typeof lengthValue !== "number" || !Number.isSafeInteger(lengthValue) || lengthValue < 0) fail();
  const length = lengthValue;
  const keys = ownStringKeys(objectValue);
  if (keys.length !== length + 1 || !keys.includes("length")) fail();
  const items: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const key = String(index);
    if (!keys.includes(key)) fail();
    items.push(serialize(dataValue(objectValue, key), ancestors));
  }
  return `[${items.join(",")}]`;
}

function serializeObject(value: object, ancestors: Set<object>): string {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail();
  const keys = [...ownStringKeys(value)].sort(compareUnicodeCodePoints);
  const parts: string[] = [];
  for (const key of keys) {
    const item = descriptor(value, key);
    if (!item.enumerable || item.get !== undefined || item.set !== undefined) fail();
    parts.push(`${JSON.stringify(key)}:${serialize(item.value, ancestors)}`);
  }
  return `{${parts.join(",")}}`;
}

function serialize(value: unknown, ancestors: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : fail();
  if (typeof value !== "object") return fail();
  if (types.isProxy(value)) fail();
  if (ancestors.has(value)) fail();
  ancestors.add(value);
  try { return Array.isArray(value) ? serializeArray(value, ancestors) : serializeObject(value, ancestors); }
  finally { ancestors.delete(value); }
}

export function canonicalJson(value: unknown): string {
  try { return serialize(value, new Set<object>()); }
  catch { return fail(); }
}

export async function canonicalSha256(input: unknown): Promise<Sha256Digest> {
  const bytes = new TextEncoder().encode(canonicalJson(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const value = `sha256:${hex}`;
  if (!/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw new Error("shared.invalid_canonical_value");
  }
  return value as Sha256Digest;
}
