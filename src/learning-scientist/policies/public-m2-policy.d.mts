export function createPolicy(): {
  decide(event: unknown, read: (pointer: string) => unknown): { readonly kind: string; readonly [k: string]: unknown };
};
