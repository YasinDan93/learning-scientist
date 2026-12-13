import type { ProjectId } from "./ids.ts";

export const MAX_CONTEXT_BYTES = 65_536;
export const DEFAULT_CONTEXT_BYTES = 16_384;

export interface DeliveryItem {
  readonly id: string;
  readonly priority: number;
  readonly text: string;
}

export interface DeliverySnapshot {
  readonly authorizationGeneration: number;
  readonly fingerprint: string;
  readonly items: readonly DeliveryItem[];
  readonly projectId: ProjectId;
  readonly schemaVersion: 1;
}

export type DeliverySnapshotInput = DeliverySnapshot;

export interface DeliverySnapshotReader {
  read(projectId: ProjectId): Promise<DeliverySnapshot | null>;
}

export type EncodedContextValidation =
  | { readonly byteLength: number; readonly valid: true }
  | {
      readonly byteLength: number;
      readonly reason: "encoded_context.too_large";
      readonly valid: false;
    };

export function createDeliverySnapshot(
  input: DeliverySnapshotInput,
): DeliverySnapshot {
  let authorizationGeneration: unknown;
  let fingerprint: unknown;
  let itemsInput: unknown;
  let itemsInputIsArray: boolean;
  let projectId: unknown;
  let schemaVersion: unknown;
  try {
    authorizationGeneration = input.authorizationGeneration;
    fingerprint = input.fingerprint;
    itemsInput = input.items;
    itemsInputIsArray = Array.isArray(itemsInput);
    projectId = input.projectId;
    schemaVersion = input.schemaVersion;
  } catch {
    throw new Error("delivery_snapshot.invalid_metadata");
  }

  if (schemaVersion !== 1) {
    throw new Error("delivery_snapshot.unsupported_schema");
  }

  if (
    !Number.isSafeInteger(authorizationGeneration) ||
    (authorizationGeneration as number) < 0 ||
    typeof fingerprint !== "string" ||
    fingerprint.trim().length === 0 ||
    typeof projectId !== "string" ||
    projectId.trim().length === 0 ||
    !itemsInputIsArray
  ) {
    throw new Error("delivery_snapshot.invalid_metadata");
  }

  const itemArray = itemsInput as readonly unknown[];
  const seen = new Set<string>();
  const items: DeliveryItem[] = [];
  let itemCount: number;
  try {
    itemCount = itemArray.length;
  } catch {
    throw new Error("delivery_snapshot.invalid_metadata");
  }

  if (!Number.isSafeInteger(itemCount) || itemCount < 0) {
    throw new Error("delivery_snapshot.invalid_metadata");
  }

  for (let index = 0; index < itemCount; index += 1) {
    let item: unknown;
    let id: unknown;
    let priority: unknown;
    let text: unknown;
    try {
      item = itemArray[index];
      id = (item as DeliveryItem).id;
      priority = (item as DeliveryItem).priority;
      text = (item as DeliveryItem).text;
    } catch {
      throw new Error("delivery_snapshot.invalid_item");
    }

    if (
      typeof id !== "string" ||
      id.trim().length === 0 ||
      typeof priority !== "number" ||
      !Number.isFinite(priority) ||
      typeof text !== "string"
    ) {
      throw new Error("delivery_snapshot.invalid_item");
    }

    if (seen.has(id)) {
      throw new Error("delivery_snapshot.duplicate_item");
    }
    seen.add(id);
    items.push(Object.freeze({ id, priority, text }));
  }

  return Object.freeze({
    authorizationGeneration: authorizationGeneration as number,
    fingerprint,
    items: Object.freeze(items),
    projectId: projectId as ProjectId,
    schemaVersion: 1,
  });
}

export function validateEncodedContext(
  text: string,
): EncodedContextValidation {
  const byteLength = new TextEncoder().encode(text).byteLength;

  if (byteLength > MAX_CONTEXT_BYTES) {
    return {
      byteLength,
      reason: "encoded_context.too_large",
      valid: false,
    };
  }

  return { byteLength, valid: true };
}
