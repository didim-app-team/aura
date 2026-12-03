import { z } from 'zod';

export const STORAGE_KEY = 'aura.chat.settings';

export const LAB_DEFAULTS = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  principalId: 'chat-lab',
  adminBearer: 'ops-dev-token',
} as const;

export const chatSettingsSchema = z.object({
  tenantId: z.string().min(1),
  principalId: z.string().min(1),
  adminBearer: z.string().min(1),
});

export type ChatSettings = z.infer<typeof chatSettingsSchema>;

export function defaultSettings(): ChatSettings {
  return { ...LAB_DEFAULTS };
}

export function parseSettings(raw: unknown): ChatSettings {
  const parsed = chatSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : defaultSettings();
}

export function loadSettings(storage?: Storage | null): ChatSettings {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!store) return defaultSettings();
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return defaultSettings();
    return parseSettings(JSON.parse(raw) as unknown);
  } catch {
    return defaultSettings();
  }
}

export function saveSettings(
  settings: ChatSettings,
  storage?: Storage | null,
): ChatSettings {
  const next = parseSettings(settings);
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (store) {
    try {
      store.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* quota / privacy mode */
    }
  }
  return next;
}

export function formatChatError(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err && (err as Error).name === 'AbortError') {
    return 'Stopped';
  }
  const msg = err instanceof Error ? err.message : String(err ?? 'unknown');
  if (msg === 'stopped' || msg === 'AbortError') return 'Stopped';
  if (msg === 'rate_limited') return 'Rate limited — try again shortly';
  if (msg.startsWith('invoke_failed:')) return `Invoke failed (${msg.slice('invoke_failed:'.length)})`;
  if (msg.startsWith('sse_open_failed:')) return `Stream failed (${msg.slice('sse_open_failed:'.length)})`;
  if (msg === 'agent_and_version_required') return 'Choose an agent and version';
  if (msg === 'principal_headers_required') return 'Set tenant and principal in Settings';
  if (msg === 'run_id_missing') return 'Gateway returned no run id';
  return msg;
}
