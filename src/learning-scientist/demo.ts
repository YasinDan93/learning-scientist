// Fixed public inputs only. This script uses no host, filesystem reader or model.
import { Notebook, type Note, type Turn } from "./notebook.ts";

export function replay() {
  const notebook = new Notebook("public-window-lab");
  const base: Turn = {input: "Which assumption should we test next?", tags: ["sum"], budgetBytes: 1800};
  function frame(label: string, book: Notebook, turn: Turn = base) {
    const packet = book.compile(turn);
    if (packet.status !== "ready") throw new Error(packet.status);
    return {label, through: book.snapshot().through, packet: JSON.parse(packet.body)};
  }
  const stages = [frame("fresh task", notebook)];
  const events = [
    notebook.capture("window", "Positive samples passed."),
    notebook.capture("signed-case", "Signed values are now allowed. Does removing the prefix hide a shorter valid suffix?"),
  ];
  stages.push(frame("correction visible before consolidation", notebook));
  const pattern: Note = {
    key: "window", kind: "pattern", tags: ["sum"], label: "Window with monotonic sums",
    summary: "Expansion preserves or increases the sum.", conditions: "Every value is nonnegative.",
    detail: "A negative value can invalidate shrinking after the target is reached.", source: "public-example:positive", level: "summary",
  };
  const question: Note = {
    key: "signed-case", kind: "question", tags: ["sum"], label: "Unresolved signed-array probe",
    summary: "Check whether a valid shorter suffix was skipped.", conditions: "Signed values; not verified yet.",
    detail: "Compare the window solver with exact interval enumeration.", source: "public-example:correction", level: "summary",
  };
  if (!notebook.settle(0, [{seq: events[0]!, note: pattern}, {seq: events[1]!, note: question}])) throw new Error("demo.settle");
  stages.push(frame("published, no duplicated pending events", notebook));
  const reopened = new Notebook(notebook.project, JSON.parse(JSON.stringify(notebook.snapshot())));
  stages.push(frame("clean session resumes the pending investigation", reopened, {
    ...base, input: "Continue the unfinished experiment.", read: {key: "signed-case", level: "detail"},
  }));
  const readings = [1, -1, 5];
  const index = readings.findIndex(value => value >= 5);
  if (index < 0) throw new Error("demo.missing_witness");
  const checked: Note = {
    ...question, kind: "mistake", label: "Counterexample to the three-element answer",
    summary: `A single reading at index ${index} reaches the target. One is the minimum nonempty length.`,
    conditions: "Observed on [1,-1,5] with target 5.",
    detail: "Discarding a prefix only while its current sum reaches the target can miss that suffix.",
    source: "public-probe:signed-1",
  };
  const cursor = reopened.snapshot().through;
  const seq = reopened.capture(checked.key, checked.summary);
  if (!reopened.settle(cursor, [{seq, note: checked}])) throw new Error("demo.probe_settle");
  stages.push(frame("record the locally checked witness", reopened));
  return {mode: "synthetic-replay", modelCalls: 0, stages};
}

if (import.meta.main) console.log(JSON.stringify(replay(), null, 2));
