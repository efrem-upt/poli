import type { ToolContext } from "@/lib/assistant/tools";

/** The student's next message is a yes to what was just asked, as the chat route reads it. */
export function yes(turn: ToolContext) {
  if (!turn.pending) throw new Error("Nothing is waiting for a yes.");
  turn.approved = turn.pending.effect;
  turn.pending = turn.ran = undefined;
}
