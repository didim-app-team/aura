import { describe, expect, it } from 'vitest';
import {
  MAX_ATTACHMENTS,
  attachmentExt,
  formatAttachmentSize,
  toInvokeAttachments,
  uploadAttachment,
  validateAttachmentFiles,
} from './attachments';

function fakeFile(name: string, type: string, size: number): File {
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

  it('POSTs bytes to /attachments and keeps enc on the content_ref', async () => {
    const calls: string[] = [];
    const file = fakeFile('note.txt', 'text/plain', 4);
    const r = await uploadAttachment({
      tenantId: 't1',
      principalId: 'u1',
      file,
      fetchImpl: async (input, init) => {
        const url = String(input);
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        const payload = JSON.parse(String(init?.body || '{}')) as {
          content_base64?: string;
        };
        expect(payload.content_base64).toBeTruthy();
        return new Response(
          JSON.stringify({
            content_uri: 's3://aura-content/tenants/t1/refs/2026/12/cid',
            content_ref: {
              name: 'note.txt',
              scheme: 's3',
              bucket: 'aura-content',
              key: 'tenants/t1/refs/2026/12/cid',
              size_bytes: 24,
              content_type: 'text/plain',
              enc: { alg: 'AES-256-GCM', kid: 'tenant:t1:user:u1:v1' },
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.ref.contentRef).toContain('s3://aura-content/');
      expect(r.ref.meta?.enc?.kid).toBe('tenant:t1:user:u1:v1');
    }
    expect(calls).toEqual(['POST /v1/attachments']);
    expect(
      toInvokeAttachments(r.ok ? [r.ref] : []).map((a) => a.name),
    ).toEqual(['note.txt']);
  });
});

describe('formatAttachmentSize', () => {
  it('formats bytes, KB and MB', () => {
    expect(formatAttachmentSize(512)).toBe('512 B');
    expect(formatAttachmentSize(1536)).toBe('1.5 KB');
    expect(formatAttachmentSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('attachmentExt', () => {
  it('returns the upper-case extension, or FILE when there is none', () => {
    expect(attachmentExt('콩쥐팥쥐.txt')).toBe('TXT');
    expect(attachmentExt('report.final.PDF')).toBe('PDF');
    expect(attachmentExt('README')).toBe('FILE');
    expect(attachmentExt('.env')).toBe('FILE');
  });
});
