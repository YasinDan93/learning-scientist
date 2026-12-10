## Learning Scientist (MCP: learning-scientist)

1. At the start of every task, call `ls_recall` with a one-line description of the task.
2. Treat recalled notes as project memory: follow rules, avoid listed mistakes, respect the checkpoint.
3. A line `experience-state … state=focus|retired` means that lesson recently failed for those problem classes: double-check before relying on it.
4. A line `decision-outcome … assumption=refuted` means that decision's assumption was disproved: do not repeat it.
5. Before starting work that a checkpoint may gate, call `ls_status` and stay inside the active scope.
6. Use `ls_inspect` to check a specific note's trust before depending on it.
7. When you learn something worth keeping, call `ls_propose`. It is stored as an unverified proposal.
8. Never say a note is verified, confirmed or approved. Only the user can confirm notes, outside these tools.
9. Never try to record decisions, erase notes, change grants or report command results through these tools.
10. Do not edit files under `.learning-scientist/` or `~/.learning-scientist/`.
11. If a tool returns an error status, continue the task without memory and tell the user once.
