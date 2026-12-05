/**
 * A fixed word for why a child-process call, the code that prepared it, or the
 * reading of its answer threw. Only `code`, `killed`, `signal` and `syscall`
 * are looked at, plus whether the value is a `SyntaxError`: "output-cap",
 * "missing" (a spawn `ENOENT`), "timeout", "exit <code>" (an integer code),
 * "signal", "unreadable-answer", else "other".
 */
export function childFailureKind(err: unknown): string {
  if (typeof err !== "object" || err === null) return "other";
  const { code, killed, signal, syscall } = err as Record<string, unknown>;
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "output-cap";
  if (
    code === "ENOENT" &&
    typeof syscall === "string" &&
    syscall.startsWith("spawn")
  )
    return "missing";
  if (killed === true) return "timeout";
  if (Number.isInteger(code)) return `exit ${code}`;
  if (typeof signal === "string") return "signal";
  if (err instanceof SyntaxError) return "unreadable-answer";
  return "other";
}
