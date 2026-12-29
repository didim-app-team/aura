/** Client for control_chat_feedback SoR (chat-feedback.md). */

export type FeedbackRating = 'up' | 'down';

export type FeedbackItem = {
  messageId: string;
  rating: FeedbackRating;
};

/**
 * Feedback key of one answer. Same value as its `turn_id` in Chat History, so a vote
 * still matches after the conversation is reopened.
 */
export function feedbackKey(runId: string): string {
  return `turn:${runId}`;
}

type Opts = {
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  base?: string;
  fetchImpl?: typeof fetch;
};

function headers(opts: Opts): Record<string, string> {
  return {
    'x-aura-tenant-id': opts.tenantId,
    'x-aura-principal-id': opts.principalId,
    ...(opts.adminBearer ? { authorization: `Bearer ${opts.adminBearer}` } : {}),
  };
}

function root(base?: string): string {
  return (base ?? '/v1').replace(/\/$/, '');
}

export async function listFeedback(
  opts: Opts & { sessionId: string },
): Promise<Map<string, FeedbackRating>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const out = new Map<string, FeedbackRating>();
  try {
    const q = new URLSearchParams({ session_id: opts.sessionId });
    const res = await fetchImpl(`${root(opts.base)}/feedback?${q}`, {
      headers: headers(opts),
    });
    if (!res.ok) return out;
    const body = (await res.json()) as {
      feedback?: Array<{ message_id?: string; rating?: string }>;
    };
    for (const row of Array.isArray(body.feedback) ? body.feedback : []) {
      if (
        typeof row.message_id === 'string' &&
        (row.rating === 'up' || row.rating === 'down')
      ) {
        out.set(row.message_id, row.rating);
      }
    }
  } catch {
    /* empty */
  }
  return out;
}

export async function upsertFeedback(
  opts: Opts & {
    sessionId: string;
    messageId: string;
    rating: FeedbackRating;
    runId?: string | null;
    agentName?: string;
    agentVersion?: string;
  },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root(opts.base)}/feedback`, {
      method: 'PUT',
      headers: {
        ...headers(opts),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        session_id: opts.sessionId,
        message_id: opts.messageId,
        rating: opts.rating,
        run_id: opts.runId || undefined,
        agent_name: opts.agentName,
        agent_version: opts.agentVersion,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function clearFeedback(
  opts: Opts & { messageId: string },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/feedback/${encodeURIComponent(opts.messageId)}`,
      {
        method: 'DELETE',
        headers: headers(opts),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

/** Toggle: same rating clears; otherwise upsert. */
export async function toggleFeedback(
  opts: Opts & {
    sessionId: string;
    /** Run that produced the voted answer (not the latest run on screen). */
    runId: string;
    next: FeedbackRating | null;
    agentName?: string;
    agentVersion?: string;
  },
): Promise<boolean> {
  const messageId = feedbackKey(opts.runId);
  if (opts.next == null) {
    return clearFeedback({ ...opts, messageId });
  }
  return upsertFeedback({ ...opts, messageId, rating: opts.next });
}
