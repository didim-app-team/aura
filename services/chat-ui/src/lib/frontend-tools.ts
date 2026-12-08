/**
 * Browser allowlist frontend tools → local run → tool_result uplink.
 */

export type FrontendToolHandler = (args: unknown) => Promise<unknown> | unknown;

/** Only after TOOL_CALL_END / status complete — never while ARGS streaming. */
export function isFrontendToolCallable(part: {
  type: string;
  status?: string;
  argsText?: string;
}): boolean {
  return (
    part.type === 'tool-call' &&
    part.status === 'complete' &&
    Boolean(part.argsText)
  );
}

const registry = new Map<string, FrontendToolHandler>();

export function registerFrontendTool(
  name: string,
  handler: FrontendToolHandler,
): void {
  registry.set(name, handler);
}

export function clearFrontendTools(): void {
  registry.clear();
}

export function listFrontendToolNames(): string[] {
  return [...registry.keys()];
}

export async function runFrontendTool(
  name: string,
  args: unknown,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const h = registry.get(name);
  if (!h) return { ok: false, error: 'tool_not_allowlisted' };
  try {
    return { ok: true, result: await h(args) };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/** Default lab tools (safe, no network). */
export function ensureDefaultFrontendTools(): void {
  if (!registry.has('get_time')) {
    registerFrontendTool('get_time', () => ({
      iso: new Date().toISOString(),
    }));
  }
  if (!registry.has('echo')) {
    registerFrontendTool('echo', (args) => args);
  }
}
