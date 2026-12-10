/** Local, trusted synthetic replay. Production authorization lives outside this fixture. */
export type Level = "index" | "summary" | "detail";
export interface Note {
  key: string;
  kind: "pattern" | "mistake" | "question";
  tags: string[];
  label: string;
  summary: string;
  conditions: string;
  detail: string;
  source: string;
  level: Level;
}
export interface Snapshot {
  project: string;
  through: number;
  notes: Note[];
}
export interface Settlement {
  seq: number;
  note: Note | null;
}
export interface Turn {
  input: string;
  tags: string[];
  budgetBytes: number;
  overrides?: string[];
  read?: { key: string; level: Level };
}
interface Event { seq: number; key: string; text: string; intent: "observe" | "replace" }
interface View { key: string; kind: Note["kind"]; level: Level; text: string; source?: string }
type ReadStatus = "delivered" | "limited" | "unavailable";
type Packet = { status: "ready" | "mandatory_overflow"; body: string; readStatus?: ReadStatus };

function render(note: Note, level: Level): View {
  const identity = {key: note.key, kind: note.kind, level};
  if (level === "index") return {...identity, text: note.label};
  const parts = [note.summary, note.conditions];
  if (level === "detail") parts.push(note.detail);
  return {...identity, text: parts.join("\n"), source: note.source};
}

/** Purely in-process notebook for one synthetic project and task branch. */
export class Notebook {
  private through: number;
  private notes: Map<string, Note>;
  private pending: Event[] = [];

  constructor(readonly project: string, snapshot?: Snapshot) {
    if (snapshot && snapshot.project !== project) throw new Error("snapshot.project_mismatch");
    this.through = snapshot?.through ?? 0;
    this.notes = new Map(structuredClone(snapshot?.notes ?? []).map(note => [note.key, note]));
  }

  capture(key: string, text: string, intent: Event["intent"] = "observe"): number {
    const seq = this.through + this.pending.length + 1;
    this.pending.push({seq, key, text, intent});
    return seq;
  }

  settle(expected: number, changes: readonly Settlement[]): boolean {
    if (expected !== this.through || changes.length === 0 || changes.length > this.pending.length) return false;
    const next = new Map(this.notes);
    for (const [i, change] of changes.entries()) {
      const event = this.pending[i]!;
      if (event.seq !== change.seq || (change.note && change.note.key !== event.key)) return false;
      if (change.note) next.set(event.key, structuredClone(change.note));
    }
    // No await or external callbacks between publication and releasing the covered prefix.
    this.notes = next;
    this.through += changes.length;
    this.pending = this.pending.slice(changes.length);
    return true;
  }

  snapshot(): Snapshot {
    return {project: this.project, through: this.through, notes: structuredClone([...this.notes.values()])};
  }

  compile(turn: Turn): Packet {
    if (!Number.isSafeInteger(turn.budgetBytes) || turn.budgetBytes < 0) throw new RangeError("budget.bytes");
    const shadowed = new Set(turn.overrides ?? []);
    const pending: Event[] = [];
    for (const event of this.pending.toReversed()) {
      if (event.intent === "replace") {
        if (shadowed.has(event.key)) continue;
        shadowed.add(event.key);
      }
      pending.push(event);
    }
    pending.reverse();
    const history: View[] = [];
    const pack = () => JSON.stringify({history, pending, input: turn.input});
    const fits = (body: string) => Buffer.byteLength(body, "utf8") <= turn.budgetBytes;
    if (!fits(pack())) return {status: "mandatory_overflow", body: ""};

    const cues = new Set(turn.tags);
    const candidates = [...this.notes.values()].map(note => ({
      note,
      explicit: turn.read?.key === note.key,
      matches: note.tags.filter(tag => cues.has(tag)).length,
    })).filter(item => !shadowed.has(item.note.key) && (item.explicit || item.matches > 0));
    candidates.sort((a, b) => Number(b.explicit) - Number(a.explicit) || b.matches - a.matches ||
      (a.note.key < b.note.key ? -1 : a.note.key > b.note.key ? 1 : 0));

    let readStatus: ReadStatus = "unavailable";
    const levels: Level[] = ["detail", "summary", "index"];
    for (const {note, explicit} of candidates) {
      const preferred = explicit ? turn.read!.level : note.level;
      if (explicit) readStatus = "limited";
      for (const level of levels.slice(levels.indexOf(preferred))) {
        history.push(render(note, level));
        if (fits(pack())) {
          if (explicit && level === preferred) readStatus = "delivered";
          break;
        }
        history.pop();
      }
    }
    return {status: "ready", body: pack(), ...(turn.read ? {readStatus} : {})};
  }
}
