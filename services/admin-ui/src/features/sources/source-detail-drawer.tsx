import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Drawer } from '@/components/drawer';
import { useAdminApi } from '@/hooks/use-admin-api';
import { formatSourceLabel } from '@/lib/display';
import { formatApiError } from '@/lib/errors';
import {
  isPlatformRow,
  listRowInfo,
  sourceDetailView,
  type DetailField,
  type SourceDetailBody,
  type SourceDetailView,
  type SourceListRow,
} from '@/lib/source-detail';
import { useSession } from '@/stores/session';

function Section({ title, empty, children }: { title: string; empty?: string; children?: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="font-medium">{title}</h3>
      {empty ? <p className="text-neutral-500">{empty}</p> : children}
    </section>
  );
}

function Fields({ fields }: { fields: DetailField[] }) {
  return (
    <dl className="grid grid-cols-[minmax(6rem,10rem)_minmax(0,1fr)] gap-x-4 gap-y-1">
      {fields.map((f) => (
        <div key={f.key} className="contents">
          <dt className="break-all text-neutral-500">{f.key}</dt>
          <dd className="whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-5">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function DetailView({ view }: { view: SourceDetailView }) {
  return (
    <>
      <Section title="Basic info">
        <Fields fields={view.info} />
      </Section>
      <Section title="Config" empty={view.config.length ? undefined : 'No config.'}>
        <Fields fields={view.config} />
      </Section>
      <Section title="Inputs" empty={view.inputs.length ? undefined : 'No inputs.'}>
        <ul className="space-y-2">
          {view.inputs.map((it) => (
            <li key={it.name} className="space-y-1 rounded-md border border-neutral-200 p-2">
              <p className="font-mono text-xs font-medium">{it.name}</p>
              <Fields
                fields={
                  it.secretRef === undefined
                    ? it.fields
                    : [...it.fields, { key: 'secret_ref', value: it.secretRef || 'Not set' }]
                }
              />
            </li>
          ))}
        </ul>
      </Section>
      <Section
        title="External addresses"
        empty={view.egressHosts.length ? undefined : 'No external addresses.'}
      >
        <ul className="space-y-1 font-mono text-xs">
          {view.egressHosts.map((h) => (
            <li key={h} className="break-all">
              {h}
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

export function SourceDetailDrawer({ source, onClose }: { source: SourceListRow; onClose: () => void }) {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const platform = isPlatformRow(source);

  const detail = useQuery({
    queryKey: ['source-detail', tenantId, source.id],
    enabled: !!tenantId && !platform,
    // Drop on close so reopening reads the latest addresses and status.
    gcTime: 0,
    queryFn: async () => {
      const r = await api.get<{ source: SourceDetailBody }>(`/v1/sources/${encodeURIComponent(source.id)}`);
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.source;
    },
  });

  return (
    <Drawer open size="xl" title={`Source · ${formatSourceLabel(source)}`} onClose={onClose}>
      <div className="space-y-5 text-sm" data-testid="source-detail">
        {platform ? (
          <>
            <Section title="Basic info">
              <Fields fields={listRowInfo(source)} />
            </Section>
            <p className="text-neutral-600">
              Details of a platform catalog source are not available from this tenant.
            </p>
          </>
        ) : detail.isError ? (
          <p className="text-red-600">{formatApiError(detail.error)}</p>
        ) : !detail.data ? (
          <p className="text-neutral-500">Loading…</p>
        ) : (
          <DetailView view={sourceDetailView(detail.data, source)} />
        )}
      </div>
    </Drawer>
  );
}
