/** Attachment → content_ref upload (chat-attachments.md). */

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

const ALLOWED_MIME = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export type ContentRefMeta = {
  name: string;
  scheme: 's3';
  bucket: string;
  key: string;
  size_bytes: number;
  content_type: string;
};

export type AttachmentRef = {
  name: string;
  contentType: string;
  size: number;
  /** s3://aura-content/... or pending:// until upload finishes */
  contentRef: string;
  meta?: ContentRefMeta;
};

export type AttachError =
  | 'too_many'
  | 'too_large'
  | 'mime_denied'
  | 'empty'
  | 'upload_failed';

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

export function validateAttachmentFiles(
  existingCount: number,
  files: File[],
): { ok: true; refs: AttachmentRef[] } | { ok: false; error: AttachError } {
  if (existingCount + files.length > MAX_ATTACHMENTS) {
    return { ok: false, error: 'too_many' };
  }
  const refs: AttachmentRef[] = [];
  for (const f of files) {
    if (!f.size) return { ok: false, error: 'empty' };
    if (f.size > MAX_ATTACHMENT_BYTES) return { ok: false, error: 'too_large' };
    const mime = f.type || 'application/octet-stream';
    if (!ALLOWED_MIME.has(mime)) return { ok: false, error: 'mime_denied' };
    refs.push({
      name: f.name,
      contentType: mime,
      size: f.size,
      contentRef: `pending://${encodeURIComponent(f.name)}`,
    });
  }
  return { ok: true, refs };
}

/** Presign + PUT one file → content_ref meta. */
export async function uploadAttachment(
  opts: Opts & { file: File },
): Promise<{ ok: true; ref: AttachmentRef } | { ok: false; error: AttachError }> {
  const gate = validateAttachmentFiles(0, [opts.file]);
  if (!gate.ok) return gate;
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const pre = await fetchImpl(`${root(opts.base)}/attachments/presign`, {
      method: 'POST',
      headers: {
        ...headers(opts),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: opts.file.name,
        content_type: opts.file.type || 'application/octet-stream',
        size_bytes: opts.file.size,
      }),
    });
    if (!pre.ok) return { ok: false, error: 'upload_failed' };
    const body = (await pre.json()) as {
      upload_url?: string;
      /** Same-origin proxy path (nginx `/s3/`) — the S3 host in upload_url is cluster-internal. */
      upload_path?: string;
      headers?: Record<string, string>;
      content_ref?: ContentRefMeta;
      content_uri?: string;
    };
    if (!body.upload_url || !body.content_ref) {
      return { ok: false, error: 'upload_failed' };
    }
    const put = await fetchImpl(body.upload_path || body.upload_url, {
      method: 'PUT',
      headers: {
        ...(body.headers || {}),
        'content-type':
          body.content_ref.content_type ||
          opts.file.type ||
          'application/octet-stream',
      },
      body: opts.file,
    });
    if (!put.ok && put.status !== 200 && put.status !== 204) {
      return { ok: false, error: 'upload_failed' };
    }
    const uri =
      body.content_uri ||
      `s3://${body.content_ref.bucket}/${body.content_ref.key}`;
    return {
      ok: true,
      ref: {
        name: body.content_ref.name,
        contentType: body.content_ref.content_type,
        size: body.content_ref.size_bytes,
        contentRef: uri,
        meta: body.content_ref,
      },
    };
  } catch {
    return { ok: false, error: 'upload_failed' };
  }
}

/** Validate then upload each file. */
export async function uploadAttachmentFiles(
  opts: Opts & { existingCount: number; files: File[] },
): Promise<
  { ok: true; refs: AttachmentRef[] } | { ok: false; error: AttachError }
> {
  const gate = validateAttachmentFiles(opts.existingCount, opts.files);
  if (!gate.ok) return gate;
  const refs: AttachmentRef[] = [];
  for (const file of opts.files) {
    const one = await uploadAttachment({ ...opts, file });
    if (!one.ok) return one;
    refs.push(one.ref);
  }
  return { ok: true, refs };
}

export function toInvokeAttachments(
  refs: AttachmentRef[],
): ContentRefMeta[] {
  return refs
    .map((r) => r.meta)
    .filter((m): m is ContentRefMeta => Boolean(m));
}

/** Human size for the attachment chips on sent messages. */
export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Upper-case extension for the pending-upload cards ("TXT"); FILE when none. */
export function attachmentExt(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'FILE';
  return name.slice(dot + 1).toUpperCase();
}
