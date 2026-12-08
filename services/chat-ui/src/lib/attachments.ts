/** Attachment → content_ref guards (chat-ui prod). */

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

export type AttachmentRef = {
  name: string;
  contentType: string;
  size: number;
  /** object store key / content_ref placeholder until upload API wired */
  contentRef: string;
};

export type AttachError =
  | 'too_many'
  | 'too_large'
  | 'mime_denied'
  | 'empty';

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
