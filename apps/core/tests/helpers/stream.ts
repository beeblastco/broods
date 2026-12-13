import type { TextStreamPart, ToolSet } from "ai";

// Test streams carry only the fields a channel reads, not a whole model step.
export async function* streamParts(
  parts: Partial<TextStreamPart<ToolSet>>[],
): AsyncGenerator<TextStreamPart<ToolSet>> {
  for (const part of parts) yield part as TextStreamPart<ToolSet>;
}
