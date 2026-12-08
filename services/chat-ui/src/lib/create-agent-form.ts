/** CreateAgent form fingerprint — dirty → new ephemeral version (DESIGN.md). */

export type CreateAgentFormSlice = {
  goal: string;
  instructions: string;
  temperature: number;
  tools: string[];
  visibility: string;
};

export function createAgentFormFingerprint(f: CreateAgentFormSlice): string {
  const tools = [...f.tools].map((t) => t.trim()).filter(Boolean).sort();
  return JSON.stringify({
    goal: f.goal.trim(),
    instructions: f.instructions.trim(),
    temperature: Number(f.temperature),
    tools,
    visibility: f.visibility,
  });
}
