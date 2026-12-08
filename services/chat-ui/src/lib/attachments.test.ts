import { describe, expect, it } from 'vitest';
import { MAX_ATTACHMENTS, validateAttachmentFiles } from './attachments';

function fakeFile(
  name: string,
  type: string,
  size: number,
): File {
  const blob = new Blob([new Uint8Array(Math.min(size, 16))], { type });
  const f = new File([blob], name, { type });
  Object.defineProperty(f, 'size', { value: size });
  return f;
}

describe('attachments', () => {
  it('accepts allowed mime', () => {
    const r = validateAttachmentFiles(0, [
      fakeFile('a.txt', 'text/plain', 10),
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.refs[0].contentRef).toContain('pending://');
  });

  it('rejects too many', () => {
    const files = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) =>
      fakeFile(`${i}.txt`, 'text/plain', 1),
    );
    const r = validateAttachmentFiles(0, files);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('too_many');
  });

  it('rejects mime', () => {
    const r = validateAttachmentFiles(0, [
      fakeFile('x.exe', 'application/octet-stream', 10),
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('mime_denied');
  });
});
