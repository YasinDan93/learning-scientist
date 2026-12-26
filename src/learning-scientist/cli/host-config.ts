// r11 O1 host configuration merge, removal, and registration inspection (Spec §3 I-4, §4 D-2).
// Handles Claude Code JSON, Codex line-preserving TOML blocks, and AGY workspace hooks JSON.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import {
  hasOpencodePluginOwnershipMarker,
  inspectOpencodePlugin,
  type OpencodePluginApiVersion,
} from "../host/opencode/plugin-template.ts";
import { checkJsonPreservation, type JsonAstNode } from "./fs-write.ts";
import type { SupportedHost } from "./paths.ts";

export type HostConfigChange = "added" | "updated" | "removed" | "unchanged";

export type HostConfigTransformResult =
  | {
      readonly ok: true;
      readonly nextText: string | null;
      readonly change: HostConfigChange;
    }
  | {
      readonly ok: false;
      readonly error:
        | "host_config_unparseable"
        | "host_config_conflict"
        | "host_config_unfaithful_json";
    };

const CLAUDE_EVENTS = ["UserPromptSubmit", "PostToolUse", "PostToolUseFailure"] as const;
const AGY_GROUP_KEY = "learning-scientist";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildOwnedCommandSet(
  ownedCommands?: readonly string[],
  extraCommands?: readonly string[],
): ReadonlySet<string> {
  const set = new Set<string>();
  if (ownedCommands !== undefined) {
    for (let i = 0; i < ownedCommands.length; i += 1) {
      const cmd = ownedCommands[i];
      if (typeof cmd === "string" && cmd.length > 0) {
        set.add(cmd);
      }
    }
  }
  if (extraCommands !== undefined) {
    for (let i = 0; i < extraCommands.length; i += 1) {
      const cmd = extraCommands[i];
      if (typeof cmd === "string" && cmd.length > 0) {
        set.add(cmd);
      }
    }
  }
  return set;
}

function isOwnedCommand(command: unknown, ownedSet: ReadonlySet<string>): command is string {
  return typeof command === "string" && ownedSet.has(command);
}

function parseJsonObjectOrEmpty(
  rawText: string | null,
):
  | { readonly ok: true; readonly obj: Record<string, unknown> }
  | { readonly ok: false; readonly error: "host_config_unparseable" } {
  if (rawText === null || rawText.trim().length === 0) {
    return { ok: true, obj: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "host_config_unparseable" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "host_config_unparseable" };
  }
  return { ok: true, obj: parsed };
}

// ---- Claude Code (I-4) ------------------------------------------------------------------------

function stripClaudeEventList(
  existingList: readonly unknown[],
  ownedSet: ReadonlySet<string>,
): { readonly kept: unknown[]; readonly hadOurs: boolean } {
  const kept: unknown[] = [];
  let hadOurs = false;
  for (let i = 0; i < existingList.length; i += 1) {
    const group = existingList[i];
    if (!isPlainObject(group)) {
      kept.push(group);
      continue;
    }
    if (isOwnedCommand(group.command, ownedSet)) {
      hadOurs = true;
      continue;
    }
    if (Array.isArray(group.hooks)) {
      const remainingHooks: unknown[] = [];
      let groupHadOurs = false;
      for (let j = 0; j < group.hooks.length; j += 1) {
        const item = group.hooks[j];
        if (isPlainObject(item) && isOwnedCommand(item.command, ownedSet)) {
          groupHadOurs = true;
        } else {
          remainingHooks.push(item);
        }
      }
      if (!groupHadOurs) {
        kept.push(group);
      } else {
        hadOurs = true;
        if (remainingHooks.length > 0) {
          kept.push({ ...group, hooks: remainingHooks });
        }
      }
      continue;
    }
    kept.push(group);
  }
  return { kept, hadOurs };
}

function isOwnedAstCommand(
  obj: Extract<JsonAstNode, { readonly kind: "object" }>,
  ownedSet: ReadonlySet<string>,
): boolean {
  const cmd = obj.entries.get("command");
  return cmd !== undefined && cmd.kind === "string" && ownedSet.has(cmd.value);
}

function stripClaudeHooksAst(
  root: JsonAstNode,
  ownedSet: ReadonlySet<string>,
): JsonAstNode {
  if (root.kind !== "object") {
    return root;
  }
  const hooksNode = root.entries.get("hooks");
  if (hooksNode === undefined || hooksNode.kind !== "object") {
    return root;
  }

  const nextHooks = new Map(hooksNode.entries);
  for (const eventName of CLAUDE_EVENTS) {
    const evNode = nextHooks.get(eventName);
    if (evNode === undefined || evNode.kind !== "array") {
      continue;
    }
    const keptGroups: JsonAstNode[] = [];
    for (let i = 0; i < evNode.items.length; i += 1) {
      const group = evNode.items[i]!;
      if (group.kind !== "object") {
        keptGroups.push(group);
        continue;
      }
      if (isOwnedAstCommand(group, ownedSet)) {
        continue;
      }
      const subHooks = group.entries.get("hooks");
      if (subHooks !== undefined && subHooks.kind === "array") {
        const remaining: JsonAstNode[] = [];
        let groupHadOurs = false;
        for (let j = 0; j < subHooks.items.length; j += 1) {
          const item = subHooks.items[j]!;
          if (item.kind === "object" && isOwnedAstCommand(item, ownedSet)) {
            groupHadOurs = true;
          } else {
            remaining.push(item);
          }
        }
        if (!groupHadOurs) {
          keptGroups.push(group);
        } else if (remaining.length > 0) {
          const nextGroupEntries = new Map(group.entries);
          nextGroupEntries.set("hooks", { kind: "array", items: remaining });
          keptGroups.push({ kind: "object", entries: nextGroupEntries });
        }
        continue;
      }
      keptGroups.push(group);
    }
    if (keptGroups.length === 0) {
      nextHooks.delete(eventName);
    } else {
      nextHooks.set(eventName, { kind: "array", items: keptGroups });
    }
  }

  const nextRoot = new Map(root.entries);
  if (nextHooks.size === 0) {
    nextRoot.delete("hooks");
  } else {
    nextRoot.set("hooks", { kind: "object", entries: nextHooks });
  }
  return { kind: "object", entries: nextRoot };
}

function mergeClaudeHostConfig(
  rawText: string | null,
  command: string,
  ownedSet: ReadonlySet<string>,
): HostConfigTransformResult {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) {
    return parsedRes;
  }
  const parsed = parsedRes.obj;
  if (
    Object.prototype.hasOwnProperty.call(parsed, "hooks") &&
    parsed.hooks !== undefined &&
    !isPlainObject(parsed.hooks)
  ) {
    return { ok: false, error: "host_config_conflict" };
  }

  const existingHooks = isPlainObject(parsed.hooks) ? parsed.hooks : {};
  const nextHooks: Record<string, unknown> = { ...existingHooks };
  let hadOurs = false;

  const hookEntry = { type: "command", command, timeout: 10 };
  for (const eventName of CLAUDE_EVENTS) {
    const rawEventList = existingHooks[eventName];
    if (rawEventList !== undefined && !Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const existingList = Array.isArray(rawEventList) ? rawEventList : [];
    const stripped = stripClaudeEventList(existingList, ownedSet);
    if (stripped.hadOurs) {
      hadOurs = true;
    }
    const nextGroup =
      eventName === "UserPromptSubmit"
        ? { hooks: [hookEntry] }
        : { matcher: "Bash", hooks: [hookEntry] };
    nextHooks[eventName] = [...stripped.kept, nextGroup];
  }

  const nextObj: Record<string, unknown> = { ...parsed, hooks: nextHooks };
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (rawText !== null && nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  if (
    rawText !== null &&
    rawText.trim().length > 0 &&
    !checkJsonPreservation(rawText, nextText, (root) => stripClaudeHooksAst(root, ownedSet)).ok
  ) {
    return { ok: false, error: "host_config_unfaithful_json" };
  }
  return { ok: true, nextText, change: hadOurs ? "updated" : "added" };
}

function removeClaudeHostConfig(
  rawText: string | null,
  ownedSet: ReadonlySet<string>,
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) {
    return parsedRes;
  }
  const parsed = parsedRes.obj;
  if (!Object.prototype.hasOwnProperty.call(parsed, "hooks") || parsed.hooks === undefined) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  if (!isPlainObject(parsed.hooks)) {
    return { ok: false, error: "host_config_conflict" };
  }

  const existingHooks = parsed.hooks;
  const nextHooks: Record<string, unknown> = { ...existingHooks };
  let hadOurs = false;

  for (const eventName of CLAUDE_EVENTS) {
    const rawEventList = existingHooks[eventName];
    if (rawEventList === undefined) {
      continue;
    }
    if (!Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const stripped = stripClaudeEventList(rawEventList, ownedSet);
    if (stripped.hadOurs) {
      hadOurs = true;
    }
    if (stripped.kept.length === 0) {
      delete nextHooks[eventName];
    } else {
      nextHooks[eventName] = stripped.kept;
    }
  }

  if (!hadOurs) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }

  const nextObj: Record<string, unknown> = { ...parsed };
  if (Object.keys(nextHooks).length === 0) {
    delete nextObj.hooks;
  } else {
    nextObj.hooks = nextHooks;
  }
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (
    rawText.trim().length > 0 &&
    !checkJsonPreservation(rawText, nextText, (root) => stripClaudeHooksAst(root, ownedSet)).ok
  ) {
    return { ok: false, error: "host_config_unfaithful_json" };
  }
  return { ok: true, nextText, change: "removed" };
}

function findClaudeRegisteredCommand(
  rawText: string,
  ownedSet: ReadonlySet<string>,
): string | null {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok || !isPlainObject(parsedRes.obj.hooks)) {
    return null;
  }
  const hooks = parsedRes.obj.hooks;
  for (const eventName of CLAUDE_EVENTS) {
    const list = hooks[eventName];
    if (!Array.isArray(list)) {
      continue;
    }
    for (let i = 0; i < list.length; i += 1) {
      const group = list[i];
      if (!isPlainObject(group)) {
        continue;
      }
      if (isOwnedCommand(group.command, ownedSet)) {
        return group.command;
      }
      if (!Array.isArray(group.hooks)) {
        continue;
      }
      for (let j = 0; j < group.hooks.length; j += 1) {
        const entry = group.hooks[j];
        if (isPlainObject(entry) && isOwnedCommand(entry.command, ownedSet)) {
          return entry.command;
        }
      }
    }
  }
  return null;
}

// ---- Codex line-preserving TOML blocks (I-4) --------------------------------------------------

interface LineRecord {
  readonly text: string;
  readonly eol: string;
}

function splitLinesPreservingEol(rawText: string): LineRecord[] {
  const out: LineRecord[] = [];
  let start = 0;
  for (let i = 0; i < rawText.length; i += 1) {
    if (rawText[i] === "\n") {
      if (i > start && rawText[i - 1] === "\r") {
        out.push({ text: rawText.slice(start, i - 1), eol: "\r\n" });
      } else {
        out.push({ text: rawText.slice(start, i), eol: "\n" });
      }
      start = i + 1;
    }
  }
  if (start < rawText.length) {
    out.push({ text: rawText.slice(start), eol: "" });
  }
  return out;
}

function joinLineRecords(records: readonly LineRecord[]): string {
  let out = "";
  for (let i = 0; i < records.length; i += 1) {
    out += records[i]!.text + records[i]!.eol;
  }
  return out;
}

function isInlineHooksAssignment(lineText: string): boolean {
  const trimmed = lineText.trimStart();
  if (!trimmed.startsWith("hooks")) {
    return false;
  }
  let idx = "hooks".length;
  while (idx < trimmed.length && (trimmed[idx] === " " || trimmed[idx] === "\t")) {
    idx += 1;
  }
  return idx < trimmed.length && trimmed[idx] === "=";
}

function scanCodexLines(
  records: readonly LineRecord[],
  ns: string,
):
  | { readonly ok: true; readonly beginIdx: number; readonly endIdx: number }
  | { readonly ok: false; readonly error: "host_config_conflict" } {
  const beginMarker = `# >>> learning-scientist ${ns} >>>`;
  const endMarker = `# <<< learning-scientist ${ns} <<<`;
  const beginIndices: number[] = [];
  const endIndices: number[] = [];

  for (let i = 0; i < records.length; i += 1) {
    const text = records[i]!.text;
    if (isInlineHooksAssignment(text)) {
      return { ok: false, error: "host_config_conflict" };
    }
    if (text === beginMarker) {
      beginIndices.push(i);
    } else if (text === endMarker) {
      endIndices.push(i);
    }
  }

  if (beginIndices.length > 1 || endIndices.length > 1 || beginIndices.length !== endIndices.length) {
    return { ok: false, error: "host_config_conflict" };
  }
  if (beginIndices.length === 1 && endIndices[0]! < beginIndices[0]!) {
    return { ok: false, error: "host_config_conflict" };
  }
  return {
    ok: true,
    beginIdx: beginIndices.length === 1 ? beginIndices[0]! : -1,
    endIdx: endIndices.length === 1 ? endIndices[0]! : -1,
  };
}

function buildCodexBlockRecords(ns: string, command: string): LineRecord[] {
  const cmdJson = JSON.stringify(command);
  const lines = [
    `# >>> learning-scientist ${ns} >>>`,
    "[[hooks.UserPromptSubmit]]",
    "[[hooks.UserPromptSubmit.hooks]]",
    'type = "command"',
    `command = ${cmdJson}`,
    "timeout = 10",
    "",
    "[[hooks.PostToolUse]]",
    "[[hooks.PostToolUse.hooks]]",
    'type = "command"',
    `command = ${cmdJson}`,
    "timeout = 10",
    `# <<< learning-scientist ${ns} <<<`,
  ];
  return lines.map((text) => ({ text, eol: "\n" }));
}

const CODEX_MANAGED_TABLE_HEADERS = new Set<string>([
  "[[hooks.UserPromptSubmit]]",
  "[[hooks.UserPromptSubmit.hooks]]",
  "[[hooks.PostToolUse]]",
  "[[hooks.PostToolUse.hooks]]",
]);

function extractForeignCodexTables(
  records: readonly LineRecord[],
  beginIdx: number,
  endIdx: number,
): LineRecord[] {
  const rescued: LineRecord[] = [];
  let inForeignTable = false;
  for (let i = beginIdx + 1; i < endIdx; i += 1) {
    const rec = records[i]!;
    const trimmed = rec.text.trim();
    if (trimmed.startsWith("[")) {
      if (CODEX_MANAGED_TABLE_HEADERS.has(trimmed)) {
        inForeignTable = false;
      } else {
        inForeignTable = true;
        rescued.push(rec);
      }
      continue;
    }
    if (inForeignTable) {
      rescued.push(rec);
    }
  }
  return rescued;
}

function mergeCodexHostConfig(
  rawText: string | null,
  ns: string,
  command: string,
): HostConfigTransformResult {
  const sourceText = rawText ?? "";
  const records = splitLinesPreservingEol(sourceText);
  const scan = scanCodexLines(records, ns);
  if (!scan.ok) {
    return scan;
  }

  const block = buildCodexBlockRecords(ns, command);
  let nextRecords: LineRecord[];
  const hadBlock = scan.beginIdx !== -1;

  if (hadBlock) {
    const rescued = extractForeignCodexTables(records, scan.beginIdx, scan.endIdx);
    nextRecords = [
      ...records.slice(0, scan.beginIdx),
      ...block,
      ...rescued,
      ...records.slice(scan.endIdx + 1),
    ];
  } else {
    const prefix = [...records];
    if (prefix.length > 0 && prefix[prefix.length - 1]!.eol === "") {
      const last = prefix[prefix.length - 1]!;
      prefix[prefix.length - 1] = { text: last.text, eol: "\n" };
    }
    nextRecords = [...prefix, ...block];
  }

  const nextText = joinLineRecords(nextRecords);
  if (rawText !== null && nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  return { ok: true, nextText, change: hadBlock ? "updated" : "added" };
}

function removeCodexHostConfig(
  rawText: string | null,
  ns: string,
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  const records = splitLinesPreservingEol(rawText);
  const scan = scanCodexLines(records, ns);
  if (!scan.ok) {
    return scan;
  }
  if (scan.beginIdx === -1) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  const rescued = extractForeignCodexTables(records, scan.beginIdx, scan.endIdx);
  const nextRecords = [
    ...records.slice(0, scan.beginIdx),
    ...rescued,
    ...records.slice(scan.endIdx + 1),
  ];
  return { ok: true, nextText: joinLineRecords(nextRecords), change: "removed" };
}

function findCodexRegisteredCommand(rawText: string, marker: string): string | null {
  const records = splitLinesPreservingEol(rawText);
  for (let i = 0; i < records.length; i += 1) {
    const trimmed = records[i]!.text.trim();
    if (!trimmed.startsWith("command")) {
      continue;
    }
    let idx = "command".length;
    while (idx < trimmed.length && (trimmed[idx] === " " || trimmed[idx] === "\t")) {
      idx += 1;
    }
    if (idx >= trimmed.length || trimmed[idx] !== "=") {
      continue;
    }
    const rhs = trimmed.slice(idx + 1).trim();
    if (!rhs.startsWith('"')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(rhs);
      if (typeof parsed === "string" && parsed.includes(marker)) {
        return parsed;
      }
    } catch {
      // Ignore non-JSON TOML strings.
    }
  }
  return null;
}

// ---- AGY workspace hooks JSON (I-4) -----------------------------------------------------------

function agyGroupFindOwnedCommand(
  group: unknown,
  ownedSet: ReadonlySet<string>,
): string | null {
  if (!isPlainObject(group)) {
    return null;
  }
  for (const val of Object.values(group)) {
    if (!Array.isArray(val)) {
      continue;
    }
    for (let i = 0; i < val.length; i += 1) {
      const entry = val[i];
      if (isPlainObject(entry) && isOwnedCommand(entry.command, ownedSet)) {
        return entry.command;
      }
    }
  }
  return null;
}

function stripAgyGroup(
  existingGroup: Record<string, unknown>,
  ownedSet: ReadonlySet<string>,
): Record<string, unknown> {
  const cleaned = Object.create(null) as Record<string, unknown>;
  for (const [key, val] of Object.entries(existingGroup)) {
    if (!Array.isArray(val)) {
      cleaned[key] = val;
      continue;
    }
    const kept: unknown[] = [];
    let removedAny = false;
    for (let i = 0; i < val.length; i += 1) {
      const entry = val[i];
      if (isPlainObject(entry) && isOwnedCommand(entry.command, ownedSet)) {
        removedAny = true;
        continue;
      }
      kept.push(entry);
    }
    if (kept.length > 0 || (!removedAny && key !== "PreInvocation" && key !== "Stop")) {
      cleaned[key] = kept;
    }
  }
  return cleaned;
}

function stripAgyHooksAst(
  root: JsonAstNode,
  ownedSet: ReadonlySet<string>,
): JsonAstNode {
  if (root.kind !== "object") {
    return root;
  }
  const groupNode = root.entries.get(AGY_GROUP_KEY);
  if (groupNode === undefined || groupNode.kind !== "object") {
    return root;
  }

  const nextGroup = new Map<string, JsonAstNode>();
  for (const [key, val] of groupNode.entries) {
    if (val.kind !== "array") {
      nextGroup.set(key, val);
      continue;
    }
    const kept: JsonAstNode[] = [];
    let removedAny = false;
    for (let i = 0; i < val.items.length; i += 1) {
      const item = val.items[i]!;
      if (item.kind === "object" && isOwnedAstCommand(item, ownedSet)) {
        removedAny = true;
        continue;
      }
      kept.push(item);
    }
    if (kept.length > 0) {
      nextGroup.set(key, { kind: "array", items: kept });
    } else if (!removedAny && key !== "PreInvocation" && key !== "Stop") {
      nextGroup.set(key, val);
    }
  }

  const nextRoot = new Map(root.entries);
  if (nextGroup.size === 0) {
    nextRoot.delete(AGY_GROUP_KEY);
  } else {
    nextRoot.set(AGY_GROUP_KEY, { kind: "object", entries: nextGroup });
  }
  return { kind: "object", entries: nextRoot };
}

function mergeAgyHostConfig(
  rawText: string | null,
  commands: readonly string[],
  ownedSet: ReadonlySet<string>,
): HostConfigTransformResult {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) {
    return parsedRes;
  }
  const parsed = parsedRes.obj;
  let hadOurs = false;
  let cleaned: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

  if (Object.prototype.hasOwnProperty.call(parsed, AGY_GROUP_KEY)) {
    const existingGroup = parsed[AGY_GROUP_KEY];
    if (!isPlainObject(existingGroup)) {
      return { ok: false, error: "host_config_conflict" };
    }
    if (
      Object.prototype.hasOwnProperty.call(existingGroup, "PreInvocation") &&
      !Array.isArray(existingGroup.PreInvocation)
    ) {
      return { ok: false, error: "host_config_conflict" };
    }
    if (
      Object.prototype.hasOwnProperty.call(existingGroup, "Stop") &&
      !Array.isArray(existingGroup.Stop)
    ) {
      return { ok: false, error: "host_config_conflict" };
    }
    hadOurs = agyGroupFindOwnedCommand(existingGroup, ownedSet) !== null;
    cleaned = stripAgyGroup(existingGroup, ownedSet);
  }

  const priorPre = Array.isArray(cleaned.PreInvocation) ? cleaned.PreInvocation : [];
  const priorStop = Array.isArray(cleaned.Stop) ? cleaned.Stop : [];
  const nextGroup = Object.create(null) as Record<string, unknown>;
  nextGroup.PreInvocation = [...priorPre, { type: "command", command: commands[0]!, timeout: 20 }];
  nextGroup.Stop = [...priorStop, { type: "command", command: commands[1]!, timeout: 20 }];
  for (const [key, val] of Object.entries(cleaned)) {
    if (key === "PreInvocation" || key === "Stop") {
      continue;
    }
    nextGroup[key] = val;
  }

  const nextObj: Record<string, unknown> = {
    ...parsed,
    [AGY_GROUP_KEY]: nextGroup,
  };
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (rawText !== null && nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  if (
    rawText !== null &&
    rawText.trim().length > 0 &&
    !checkJsonPreservation(rawText, nextText, (root) => stripAgyHooksAst(root, ownedSet)).ok
  ) {
    return { ok: false, error: "host_config_unfaithful_json" };
  }
  return { ok: true, nextText, change: hadOurs ? "updated" : "added" };
}

function removeAgyHostConfig(
  rawText: string | null,
  ownedSet: ReadonlySet<string>,
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) {
    return parsedRes;
  }
  const parsed = parsedRes.obj;
  if (!Object.prototype.hasOwnProperty.call(parsed, AGY_GROUP_KEY)) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  const existingGroup = parsed[AGY_GROUP_KEY];
  if (!isPlainObject(existingGroup)) {
    return { ok: false, error: "host_config_conflict" };
  }
  if (agyGroupFindOwnedCommand(existingGroup, ownedSet) === null) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }

  const cleaned = stripAgyGroup(existingGroup, ownedSet);
  const nextObj: Record<string, unknown> = { ...parsed };
  if (Object.keys(cleaned).length === 0) {
    delete nextObj[AGY_GROUP_KEY];
  } else {
    nextObj[AGY_GROUP_KEY] = cleaned;
  }
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (
    rawText.trim().length > 0 &&
    !checkJsonPreservation(rawText, nextText, (root) => stripAgyHooksAst(root, ownedSet)).ok
  ) {
    return { ok: false, error: "host_config_unfaithful_json" };
  }
  return { ok: true, nextText, change: "removed" };
}

function findAgyRegisteredCommand(
  rawText: string,
  ownedSet: ReadonlySet<string>,
): string | null {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) {
    return null;
  }
  const group = parsedRes.obj[AGY_GROUP_KEY];
  return agyGroupFindOwnedCommand(group, ownedSet);
}

// ---- OpenCode managed plugin file -------------------------------------------------------------

function mergeOpencodePluginConfig(
  rawText: string | null,
  pluginContent: string,
): HostConfigTransformResult {
  if (rawText !== null && !hasOpencodePluginOwnershipMarker(rawText)) {
    return { ok: false, error: "host_config_conflict" };
  }
  if (rawText !== null && rawText === pluginContent) {
    return { ok: true, nextText: pluginContent, change: "unchanged" };
  }
  return {
    ok: true,
    nextText: pluginContent,
    change: rawText === null ? "added" : "updated",
  };
}

function removeOpencodePluginConfig(rawText: string | null): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  if (!hasOpencodePluginOwnershipMarker(rawText)) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  return { ok: true, nextText: null, change: "removed" };
}

export function inspectRegisteredOpencodePlugin(
  rawText: string,
  expectedHookConfigPath: string,
): { readonly binPath: string; readonly apiVersion: OpencodePluginApiVersion | null } | null {
  return inspectOpencodePlugin(rawText, expectedHookConfigPath);
}

export function findRegisteredOpencodeBinary(
  rawText: string,
  expectedHookConfigPath: string,
): string | null {
  const inspected = inspectOpencodePlugin(rawText, expectedHookConfigPath);
  return inspected !== null ? inspected.binPath : null;
}

// ---- Public dispatchers -----------------------------------------------------------------------

export function mergeHostConfig(input: {
  readonly host: SupportedHost;
  readonly rawText: string | null;
  readonly ns: string;
  readonly commands: readonly string[];
  readonly marker: string;
  readonly ownedCommands?: readonly string[];
  readonly pluginContent?: string;
}): HostConfigTransformResult {
  if (input.host === "claude-code") {
    const ownedSet = buildOwnedCommandSet(input.ownedCommands, [input.commands[0]!]);
    return mergeClaudeHostConfig(input.rawText, input.commands[0]!, ownedSet);
  }
  if (input.host === "codex") {
    return mergeCodexHostConfig(input.rawText, input.ns, input.commands[0]!);
  }
  if (input.host === "opencode") {
    return mergeOpencodePluginConfig(input.rawText, input.pluginContent ?? "");
  }
  const ownedSet = buildOwnedCommandSet(input.ownedCommands, input.commands);
  return mergeAgyHostConfig(input.rawText, input.commands, ownedSet);
}

export function removeHostConfig(input: {
  readonly host: SupportedHost;
  readonly rawText: string | null;
  readonly ns: string;
  readonly marker: string;
  readonly ownedCommands?: readonly string[];
}): HostConfigTransformResult {
  if (input.host === "claude-code") {
    const ownedSet = buildOwnedCommandSet(input.ownedCommands);
    return removeClaudeHostConfig(input.rawText, ownedSet);
  }
  if (input.host === "codex") {
    return removeCodexHostConfig(input.rawText, input.ns);
  }
  if (input.host === "opencode") {
    return removeOpencodePluginConfig(input.rawText);
  }
  const ownedSet = buildOwnedCommandSet(input.ownedCommands);
  return removeAgyHostConfig(input.rawText, ownedSet);
}

export function findRegisteredHostCommand(
  host: SupportedHost,
  rawText: string,
  marker: string,
  ownedCommands?: readonly string[],
): string | null {
  if (host === "claude-code") {
    const ownedSet = buildOwnedCommandSet(ownedCommands);
    return findClaudeRegisteredCommand(rawText, ownedSet);
  }
  if (host === "codex") {
    return findCodexRegisteredCommand(rawText, marker);
  }
  if (host === "opencode") {
    return findRegisteredOpencodeBinary(rawText, marker);
  }
  const ownedSet = buildOwnedCommandSet(ownedCommands);
  return findAgyRegisteredCommand(rawText, ownedSet);
}
