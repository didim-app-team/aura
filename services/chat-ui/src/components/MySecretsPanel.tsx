import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/api-error';
import {
  createMySecret,
  deleteMySecret,
  listMySecrets,
  updateMySecret,
  type MySecret,
  secretUseLabels,
} from '@/lib/my-inputs';

export type MySecretsPanelProps = {
  tenantId: string;
  principalId: string;
  adminBearer?: string;
};

/**
 * Profile "시크릿 관리" (bundle-inputs-user-secrets.md §6.2).
 * Values are write-only — the list shows names and where each one is used.
 */
export function MySecretsPanel({ tenantId, principalId, adminBearer }: MySecretsPanelProps) {
  const opts = { tenantId, principalId, adminBearer };
  const [items, setItems] = useState<MySecret[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [description, setDescription] = useState('');
  const [rotateId, setRotateId] = useState<string | null>(null);
  const [rotateValue, setRotateValue] = useState('');

  const reload = useCallback(async () => {
    try {
      setItems(await listMySecrets({ tenantId, principalId, adminBearer }));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [tenantId, principalId, adminBearer]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function onAdd() {
    if (!name.trim() || !value) {
      setError('이름과 값을 입력하세요');
      return;
    }
    await run(async () => {
      await createMySecret({ ...opts, name: name.trim(), value, description: description.trim() || undefined });
      setName('');
      setValue('');
      setDescription('');
    });
  }

  async function onRotate(id: string) {
    if (!rotateValue) return;
    await run(async () => {
      await updateMySecret({ ...opts, id, value: rotateValue });
      setRotateId(null);
      setRotateValue('');
    });
  }

  async function onDelete(s: MySecret) {
    const uses = secretUseLabels(s.used_by).join(', ');
    if (s.overlay_mode && uses) {
      setError(uses + '에서 사용 중인 시크릿입니다. 연결을 해제한 뒤 삭제하세요.');
      return;
    }
    const msg = uses
      ? `"${s.name}"은(는) ${uses}에 연결돼 있어요. 연결을 함께 해제하고 삭제할까요?`
      : `"${s.name}"을(를) 삭제할까요?`;
    if (!window.confirm(msg)) return;
    await run(async () => {
      try {
        await deleteMySecret({ ...opts, id: s.id, force: s.used_by.length > 0 });
      } catch (e) {
        // Bound meanwhile → the user already agreed to unbind.
        if (!s.overlay_mode && e instanceof ApiError && e.status === 409) {
          await deleteMySecret({ ...opts, id: s.id, force: true });
          return;
        }
        throw e;
      }
    });
  }

  return (
    <div className="grid gap-4" id="my-secrets">
      <p className="text-sm text-[var(--aura-chat-muted)]">
        MCP 도구에 쓸 내 API 키·토큰을 보관합니다. 저장한 값은 다시 보여주지 않아요 — 바꾸려면 새 값으로 교체하세요.
      </p>
      {error ? <p className="text-xs text-[var(--aura-chat-danger)]">{error}</p> : null}
      <ul className="grid gap-2">
        {items.length === 0 ? (
          <li className="text-sm text-[var(--aura-chat-muted)]">등록한 시크릿이 없어요.</li>
        ) : null}
        {items.map((s) => (
          <li key={s.id} className="rounded-md border border-[var(--aura-chat-border,#E5E5E5)] p-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{s.name}</p>
                {s.description ? <p className="text-xs text-[var(--aura-chat-muted)]">{s.description}</p> : null}
                <p className="text-xs text-[var(--aura-chat-muted)]">
                  {s.used_by.length
                    ? `사용처: ${secretUseLabels(s.used_by).join(', ')}`
                    : '사용처 없음'}
                </p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setRotateId(rotateId === s.id ? null : s.id)}>
                  값 교체
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void onDelete(s)}>
                  삭제
                </Button>
              </div>
            </div>
            {rotateId === s.id ? (
              <div className="mt-2 flex gap-2">
                <Input
                  type="password"
                  autoComplete="off"
                  placeholder="새 값"
                  value={rotateValue}
                  onChange={(e) => setRotateValue(e.target.value)}
                />
                <Button type="button" size="sm" disabled={busy || !rotateValue} onClick={() => void onRotate(s.id)}>
                  저장
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="grid gap-2 rounded-md border border-dashed p-3">
        <Label htmlFor="my-secret-name">새 시크릿</Label>
        <Input id="my-secret-name" placeholder="이름 (예: 내 Notion 토큰)" value={name} onChange={(e) => setName(e.target.value)} />
        <Input
          id="my-secret-value"
          type="password"
          autoComplete="off"
          placeholder="값"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <Input placeholder="설명 (선택)" value={description} onChange={(e) => setDescription(e.target.value)} />
        <div className="flex justify-end">
          <Button type="button" size="sm" disabled={busy} onClick={() => void onAdd()}>
            추가
          </Button>
        </div>
      </div>
    </div>
  );
}
