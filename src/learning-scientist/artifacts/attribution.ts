export interface ArtifactChangeEntry {
  readonly object: string;
  readonly version: string;
  readonly existingBeforeTask?: boolean;
  readonly untracked?: boolean;
  readonly format?: string;
}

export type ArtifactReceiptKind =
  | "edit"
  | "test_passed"
  | "test_failed"
  | "review_accepted"
  | "rework_requested"
  | "revert";

export interface ArtifactReceiptEntry {
  readonly task: string;
  readonly object: string;
  readonly version: string;
  readonly kind: ArtifactReceiptKind;
  readonly actor?: string;
  readonly detail?: string;
}

export interface ArtifactAttributionInput {
  readonly task: string;
  readonly changes: readonly ArtifactChangeEntry[];
  readonly receipts: readonly ArtifactReceiptEntry[];
  readonly supportedFormats?: readonly string[];
}

export interface ArtifactAttributionResult {
  readonly attributed: readonly string[];
  readonly tested: readonly string[];
  readonly reviewed: readonly string[];
  readonly staleTests: readonly { readonly object: string; readonly testedVersion: string; readonly currentVersion: string }[];
  readonly evidencedFailures: readonly { readonly object: string; readonly version: string; readonly detail: string }[];
  readonly finalOnlyUnknownAuthorship: readonly string[];
  readonly unsupportedFormatGaps: readonly { readonly object: string; readonly format: string }[];
}

/**
 * 1C Work & Code Artifact Attribution Engine (H04, H05, C05, A03):
 * - Separates pre-existing unrelated edits from task-attributed edits/untracked files;
 * - Requires exact (task, object, version) receipt matching before marking an artifact `tested` or `reviewed`;
 * - Preserves reverted failed attempts from explicit receipts even when absent from the final diff;
 * - Keeps final-only documents without edit receipts explicitly unattributed (unknown authorship/rationale);
 * - Never initiates directory-wide scans for unsupported formats — emits explicit `unsupportedFormatGaps`!
 */
export function evaluateArtifactAttribution(
  input: ArtifactAttributionInput,
): ArtifactAttributionResult {
  const attributed: string[] = [];
  const tested: string[] = [];
  const reviewed: string[] = [];
  const staleTests: { readonly object: string; readonly testedVersion: string; readonly currentVersion: string }[] = [];
  const evidencedFailures: { readonly object: string; readonly version: string; readonly detail: string }[] = [];
  const finalOnlyUnknownAuthorship: string[] = [];
  const unsupportedFormatGaps: { readonly object: string; readonly format: string }[] = [];

  const supportedSet = input.supportedFormats ? new Set(input.supportedFormats) : null;

  for (const change of input.changes) {
    if (supportedSet && change.format && !supportedSet.has(change.format)) {
      unsupportedFormatGaps.push({ object: change.object, format: change.format });
      continue;
    }

    const taskReceiptsForObject = input.receipts.filter(
      (r) => r.task === input.task && r.object === change.object,
    );

    const hasExactEdit = taskReceiptsForObject.some(
      (r) => r.kind === "edit" && r.version === change.version,
    );
    const exactTestPassed = taskReceiptsForObject.some(
      (r) => r.kind === "test_passed" && r.version === change.version,
    );
    const exactReviewAccepted = taskReceiptsForObject.some(
      (r) => r.kind === "review_accepted" && r.version === change.version,
    );

    if (hasExactEdit) {
      attributed.push(change.object);
    }

    if (exactTestPassed) {
      tested.push(change.object);
    } else if (hasExactEdit || !change.existingBeforeTask) {
      const olderPass = taskReceiptsForObject.find(
        (r) => r.kind === "test_passed" && r.version !== change.version,
      );
      if (olderPass) {
        staleTests.push({
          object: change.object,
          testedVersion: olderPass.version,
          currentVersion: change.version,
        });
      }
    }

    // Exact-version review contribution is credited even when authorship belongs to someone else or is unknown!
    if (exactReviewAccepted) {
      reviewed.push(change.object);
    }

    if (
      !hasExactEdit &&
      !change.existingBeforeTask &&
      taskReceiptsForObject.length === 0
    ) {
      // Final-only file with zero receipts: authorship and prior rationale remain unknown!
      finalOnlyUnknownAuthorship.push(change.object);
    }
  }

  // Capture evidenced failed/reverted attempts from task receipts (even if absent from final changes!).
  const failedByObjVer = new Map<string, ArtifactReceiptEntry>();
  for (const r of input.receipts) {
    if (r.task !== input.task) continue;
    if (r.kind === "test_failed" || r.kind === "revert") {
      const key = `${r.object}\u0000${r.version}`;
      if (!failedByObjVer.has(key) || r.kind === "test_failed") {
        failedByObjVer.set(key, r);
      }
    }
  }
  for (const entry of failedByObjVer.values()) {
    evidencedFailures.push({
      object: entry.object,
      version: entry.version,
      detail: entry.detail ?? `${entry.kind} observed at ${entry.object}@${entry.version}`,
    });
  }

  return {
    attributed,
    tested,
    reviewed,
    staleTests,
    evidencedFailures,
    finalOnlyUnknownAuthorship,
    unsupportedFormatGaps,
  };
}

export interface CoChangeTaskReceipt {
  readonly receiptId: string;
  readonly files: readonly string[];
  readonly outcome: "accepted" | "rework" | "unaffiliated";
  readonly grantActive: boolean;
}

export interface CoChangeAssociation {
  readonly file: string;
  readonly acceptedCount: number;
  readonly reworkCount: number;
}

/**
 * H04 Co-Change Extension (M4):
 * - Separates accepted co-changes from returned-for-rework co-changes;
 * - Unaffiliated edits with unknown attribution contribute ZERO weight;
 * - Revoked history receipts leak ZERO file names or counts!
 */
export function computeCoChangeAssociations(
  focusFile: string,
  receipts: readonly CoChangeTaskReceipt[],
): readonly CoChangeAssociation[] {
  const counts = new Map<string, { accepted: number; rework: number }>();

  for (const receipt of receipts) {
    if (!receipt.grantActive) continue;
    if (receipt.outcome === "unaffiliated") continue;
    if (!receipt.files.includes(focusFile)) continue;

    for (const file of new Set(receipt.files)) {
      if (file === focusFile) continue;
      const entry = counts.get(file) ?? { accepted: 0, rework: 0 };
      if (receipt.outcome === "accepted") entry.accepted += 1;
      else if (receipt.outcome === "rework") entry.rework += 1;
      counts.set(file, entry);
    }
  }

  return [...counts.entries()]
    .map(([file, c]) => ({ file, acceptedCount: c.accepted, reworkCount: c.rework }))
    .sort((a, b) => b.acceptedCount - a.acceptedCount || a.file.localeCompare(b.file));
}
