import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type TeamRevisionState = "private" | "nominated" | "approved" | "withdrawn" | "superseded";
export type TeamPrincipalRole = "contributor" | "maintainer" | "team_member" | "outsider";

export interface TeamPrincipalMembership {
  readonly principalId: string;
  readonly role: TeamPrincipalRole;
  readonly grantActive: boolean;
}

export interface TeamRevisionRecord {
  readonly revisionId: string;
  readonly authorId: string;
  readonly projectNamespace: string;
  readonly scope: "private" | "personal_default" | "project" | "team";
  readonly statement?: string;
  state: TeamRevisionState;
  reviewerId: string | null;
  readonly sharingRights: "team_only" | "exportable_with_redaction";
  readonly conditions: string;
  readonly originalOwnerId?: string;
  readonly taskId?: string | null;
}

export interface ProjectExceptionRecord {
  readonly exceptionId: string;
  readonly projectNamespace: string;
  readonly teamRevisionId: string;
  readonly rationale: string;
  active: boolean;
}

export interface TaskExceptionRecord {
  readonly exceptionId: string;
  readonly taskId: string;
  readonly projectNamespace: string;
  readonly ruleRevisionId: string;
  readonly rationale: string;
  active: boolean;
}

interface PersistedTeamGovernanceState {
  readonly schemaVersion: 1;
  readonly cacheGeneration: number;
  readonly principals: readonly TeamPrincipalMembership[];
  readonly revisions: readonly TeamRevisionRecord[];
  readonly exceptions: readonly ProjectExceptionRecord[];
  readonly taskExceptions: readonly TaskExceptionRecord[];
}

/**
 * 5A Durable Team Governance & Isolation Store (A01–A05, C07, N03, P04):
 * - Persists across separate processes via atomic sidecar state (strictly outside M1 minimal SQLite schema);
 * - Resolves principal roles and active grants inside the trusted core (never blindly trusts caller claims
 *   when principals are registered);
 * - Separates private, personal default, project, task exception, and team consensus rules cleanly;
 * - Nomination leaves the team baseline intact (teammates read `null` until authorized maintainer approval);
 * - Withdrawal propagates immediately to all subsequent teammate reads (returns `null`) and bumps cache generation;
 * - Cross-boundary transfers require explicit sharing rights + redaction and preserve original ownership attribution!
 */
export class TeamGovernanceStore {
  private readonly principals = new Map<string, TeamPrincipalMembership>();
  private readonly revisions = new Map<string, TeamRevisionRecord>();
  private readonly exceptions = new Map<string, ProjectExceptionRecord>();
  private readonly taskExceptions = new Map<string, TaskExceptionRecord>();
  private cacheGeneration = 1;
  private storagePath: string | null = null;

  constructor(options?: {
    readonly storagePath?: string;
    readonly principals?: readonly TeamPrincipalMembership[];
  }) {
    this.storagePath = options?.storagePath ?? null;
    for (const p of options?.principals ?? []) {
      this.principals.set(p.principalId, { ...p });
    }
  }

  static openDurable(
    storagePath: string,
    defaultPrincipals: readonly TeamPrincipalMembership[] = [],
  ): TeamGovernanceStore {
    if (existsSync(storagePath)) {
      const parsed = JSON.parse(readFileSync(storagePath, "utf8")) as PersistedTeamGovernanceState;
      const store = new TeamGovernanceStore({
        storagePath,
        principals: parsed.principals ?? defaultPrincipals,
      });
      store.cacheGeneration = Number(parsed.cacheGeneration ?? 1);
      for (const rev of parsed.revisions ?? []) {
        store.revisions.set(rev.revisionId, { ...rev });
      }
      for (const exc of parsed.exceptions ?? []) {
        store.exceptions.set(exc.exceptionId, { ...exc });
      }
      for (const tExc of parsed.taskExceptions ?? []) {
        store.taskExceptions.set(tExc.exceptionId, { ...tExc });
      }
      return store;
    }
    const store = new TeamGovernanceStore({ storagePath, principals: defaultPrincipals });
    store.save();
    return store;
  }

  save(): void {
    if (!this.storagePath) return;
    const state: PersistedTeamGovernanceState = {
      schemaVersion: 1,
      cacheGeneration: this.cacheGeneration,
      principals: [...this.principals.values()],
      revisions: [...this.revisions.values()],
      exceptions: [...this.exceptions.values()],
      taskExceptions: [...this.taskExceptions.values()],
    };
    mkdirSync(dirname(this.storagePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.storagePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.storagePath);
  }

  registerPrincipal(membership: TeamPrincipalMembership): void {
    this.principals.set(membership.principalId, { ...membership });
    this.save();
  }

  private resolveMaintainerAuthority(principalId: string, callerClaim?: boolean): boolean {
    if (this.principals.size > 0) {
      const rec = this.principals.get(principalId);
      return Boolean(rec && rec.grantActive && rec.role === "maintainer");
    }
    return Boolean(callerClaim);
  }

  private resolveTeamMemberAuthority(principalId?: string, callerClaim?: boolean): boolean {
    if (this.principals.size > 0 && principalId !== undefined) {
      const rec = this.principals.get(principalId);
      return Boolean(rec && rec.grantActive && rec.role !== "outsider");
    }
    return Boolean(callerClaim);
  }

  private resolveContributorAuthority(principalId: string): boolean {
    if (this.principals.size > 0) {
      const rec = this.principals.get(principalId);
      return Boolean(rec && rec.grantActive && rec.role !== "outsider");
    }
    return true;
  }

  getCacheGeneration(): number {
    return this.cacheGeneration;
  }

  recordPrivateRule(input: {
    readonly revisionId: string;
    readonly authorId: string;
    readonly projectNamespace: string;
    readonly statement: string;
    readonly conditions?: string;
  }): TeamRevisionRecord {
    const rec: TeamRevisionRecord = {
      revisionId: input.revisionId,
      authorId: input.authorId,
      originalOwnerId: input.authorId,
      projectNamespace: input.projectNamespace,
      scope: "private",
      statement: input.statement,
      state: "private",
      reviewerId: null,
      sharingRights: "team_only",
      conditions: input.conditions ?? "private-only",
    };
    this.revisions.set(rec.revisionId, rec);
    this.save();
    return { ...rec };
  }

  recordPersonalDefault(input: {
    readonly revisionId: string;
    readonly ownerId: string;
    readonly projectNamespace: string;
    readonly statement: string;
    readonly conditions?: string;
  }): TeamRevisionRecord {
    const rec: TeamRevisionRecord = {
      revisionId: input.revisionId,
      authorId: input.ownerId,
      originalOwnerId: input.ownerId,
      projectNamespace: input.projectNamespace,
      scope: "personal_default",
      statement: input.statement,
      state: "private",
      reviewerId: null,
      sharingRights: "exportable_with_redaction",
      conditions: input.conditions ?? "personal-default",
    };
    this.revisions.set(rec.revisionId, rec);
    this.save();
    return { ...rec };
  }

  recordProjectRule(input: {
    readonly revisionId: string;
    readonly authorId: string;
    readonly projectNamespace: string;
    readonly statement: string;
    readonly conditions?: string;
  }): TeamRevisionRecord {
    const rec: TeamRevisionRecord = {
      revisionId: input.revisionId,
      authorId: input.authorId,
      originalOwnerId: input.authorId,
      projectNamespace: input.projectNamespace,
      scope: "project",
      statement: input.statement,
      state: "approved",
      reviewerId: input.authorId,
      sharingRights: "team_only",
      conditions: input.conditions ?? "project-scoped",
    };
    this.revisions.set(rec.revisionId, rec);
    this.save();
    return { ...rec };
  }

  nominate(input: {
    readonly revisionId: string;
    readonly authorId: string;
    readonly projectNamespace: string;
    readonly statement?: string;
    readonly sharingRights?: "team_only" | "exportable_with_redaction";
    readonly conditions?: string;
  }): { readonly ok: true; readonly state: "nominated" } | { readonly ok: false; readonly reason: string } {
    if (!this.resolveContributorAuthority(input.authorId)) {
      return { ok: false, reason: "contributor_authority_required" };
    }
    this.revisions.set(input.revisionId, {
      revisionId: input.revisionId,
      authorId: input.authorId,
      originalOwnerId: input.authorId,
      projectNamespace: input.projectNamespace,
      scope: "team",
      statement: input.statement,
      state: "nominated",
      reviewerId: null,
      sharingRights: input.sharingRights ?? "team_only",
      conditions: input.conditions ?? "team-scoped",
    });
    this.save();
    return { ok: true, state: "nominated" };
  }

  approve(input: {
    readonly revisionId: string;
    readonly reviewerId: string;
    readonly isMaintainer?: boolean;
  }): { readonly ok: true; readonly state: "approved" } | { readonly ok: false; readonly reason: string } {
    if (!this.resolveMaintainerAuthority(input.reviewerId, input.isMaintainer)) {
      return { ok: false, reason: "maintainer_authority_required" };
    }
    const rec = this.revisions.get(input.revisionId);
    if (!rec || rec.state !== "nominated") {
      return { ok: false, reason: "revision_not_nominated" };
    }
    rec.state = "approved";
    rec.reviewerId = input.reviewerId;
    this.cacheGeneration += 1;
    this.save();
    return { ok: true, state: "approved" };
  }

  withdraw(input: {
    readonly revisionId: string;
    readonly actorId: string;
    readonly isMaintainer?: boolean;
  }): { readonly ok: true; readonly state: "withdrawn" } | { readonly ok: false; readonly reason: string } {
    const rec = this.revisions.get(input.revisionId);
    if (!rec) return { ok: false, reason: "revision_not_found" };
    const isAuthorizedMaintainer = this.resolveMaintainerAuthority(input.actorId, input.isMaintainer);
    const isAuthorWithActiveGrant =
      rec.authorId === input.actorId && this.resolveContributorAuthority(input.actorId);
    if (!isAuthorizedMaintainer && !isAuthorWithActiveGrant) {
      return { ok: false, reason: "withdrawal_authority_required" };
    }
    rec.state = "withdrawn";
    this.cacheGeneration += 1;
    this.save();
    return { ok: true, state: "withdrawn" };
  }

  readAsTeammate(input: {
    readonly revisionId: string;
    readonly readerId?: string;
    readonly isTeamMember?: boolean;
    readonly projectNamespace?: string;
    readonly taskId?: string;
  }): string | null {
    if (!this.resolveTeamMemberAuthority(input.readerId, input.isTeamMember)) return null;
    const rec = this.revisions.get(input.revisionId);
    if (!rec) return null;
    if (rec.scope === "private" || rec.scope === "personal_default") {
      return input.readerId !== undefined && input.readerId === rec.authorId ? rec.revisionId : null;
    }
    if (rec.scope === "project") {
      if (input.projectNamespace !== undefined && rec.projectNamespace !== input.projectNamespace) {
        return null;
      }
      return rec.state === "approved" ? rec.revisionId : null;
    }
    if (rec.state !== "approved") return null;
    // Project exception overrides team rule for that specific project without mutating team baseline.
    if (input.projectNamespace) {
      const hasProjectExc = [...this.exceptions.values()].some(
        (e) =>
          e.active &&
          e.projectNamespace === input.projectNamespace &&
          e.teamRevisionId === rec.revisionId,
      );
      if (hasProjectExc) return null;
    }
    // Task exception overrides for that specific task only.
    if (input.taskId) {
      const hasTaskExc = [...this.taskExceptions.values()].some(
        (e) => e.active && e.taskId === input.taskId && e.ruleRevisionId === rec.revisionId,
      );
      if (hasTaskExc) return null;
    }
    return rec.revisionId;
  }

  getRevision(revisionId: string): TeamRevisionRecord | null {
    const rec = this.revisions.get(revisionId);
    return rec ? { ...rec } : null;
  }

  hasRegisteredPrincipals(): boolean {
    return this.principals.size > 0;
  }

  /**
   * Lists all approved team rules visible to an authorized reader in `projectNamespace`
   * (excluding nominated/withdrawn rules, unauthorized readers, and active project/task exceptions).
   */
  listApprovedRulesForReader(input: {
    readonly readerId: string;
    readonly projectNamespace: string;
    readonly taskId?: string;
    readonly isTeamMember?: boolean;
  }): readonly TeamRevisionRecord[] {
    if (!this.resolveTeamMemberAuthority(input.readerId, input.isTeamMember)) {
      return [];
    }
    const visible: TeamRevisionRecord[] = [];
    for (const rec of this.revisions.values()) {
      if (rec.scope !== "team" || rec.state !== "approved") continue;
      if (rec.projectNamespace !== input.projectNamespace) continue;
      const hasProjectExc = [...this.exceptions.values()].some(
        (e) =>
          e.active &&
          e.projectNamespace === input.projectNamespace &&
          e.teamRevisionId === rec.revisionId,
      );
      if (hasProjectExc) continue;
      if (input.taskId) {
        const hasTaskExc = [...this.taskExceptions.values()].some(
          (e) => e.active && e.taskId === input.taskId && e.ruleRevisionId === rec.revisionId,
        );
        if (hasTaskExc) continue;
      }
      visible.push({ ...rec });
    }
    return visible;
  }

  recordProjectException(input: {
    readonly exceptionId: string;
    readonly projectNamespace: string;
    readonly teamRevisionId: string;
    readonly rationale: string;
  }): ProjectExceptionRecord {
    const record: ProjectExceptionRecord = {
      exceptionId: input.exceptionId,
      projectNamespace: input.projectNamespace,
      teamRevisionId: input.teamRevisionId,
      rationale: input.rationale,
      active: true,
    };
    this.exceptions.set(input.exceptionId, record);
    this.save();
    return { ...record };
  }

  revokeProjectException(exceptionId: string): boolean {
    const existing = this.exceptions.get(exceptionId);
    if (!existing) return false;
    existing.active = false;
    this.cacheGeneration += 1;
    this.save();
    return true;
  }

  recordTaskException(input: {
    readonly exceptionId: string;
    readonly taskId: string;
    readonly projectNamespace: string;
    readonly ruleRevisionId: string;
    readonly rationale: string;
  }): TaskExceptionRecord {
    const record: TaskExceptionRecord = {
      exceptionId: input.exceptionId,
      taskId: input.taskId,
      projectNamespace: input.projectNamespace,
      ruleRevisionId: input.ruleRevisionId,
      rationale: input.rationale,
      active: true,
    };
    this.taskExceptions.set(input.exceptionId, record);
    this.save();
    return { ...record };
  }

  /**
   * A04 Cross-boundary Team -> Personal export check:
   * Redaction alone is NEVER sufficient without explicit `exportable_with_redaction` sharing rights,
   * and authorized transfer preserves explicit original owner/team attribution!
   */
  exportToPersonal(input: {
    readonly revisionId: string;
    readonly hasExportRight: boolean;
    readonly redacted: boolean;
    readonly targetOwnerId?: string;
  }): {
    readonly allowed: boolean;
    readonly reason: string;
    readonly transferredOwnership?: {
      readonly sourceRevisionId: string;
      readonly originalOwnerId: string;
      readonly sourceProjectNamespace: string;
      readonly recipientOwnerId: string | null;
      readonly sharingRights: "exportable_with_redaction";
    };
  } {
    const rec = this.revisions.get(input.revisionId);
    if (!rec || rec.state !== "approved") {
      return { allowed: false, reason: "revision_not_approved" };
    }
    if (!input.hasExportRight || rec.sharingRights !== "exportable_with_redaction") {
      return { allowed: false, reason: "sharing_right_required_for_personal_export" };
    }
    if (!input.redacted) {
      return { allowed: false, reason: "deidentification_required_before_export" };
    }
    return {
      allowed: true,
      reason: "authorized_redacted_export",
      transferredOwnership: {
        sourceRevisionId: rec.revisionId,
        originalOwnerId: rec.originalOwnerId ?? rec.authorId,
        sourceProjectNamespace: rec.projectNamespace,
        recipientOwnerId: input.targetOwnerId ?? null,
        sharingRights: "exportable_with_redaction",
      },
    };
  }
}
