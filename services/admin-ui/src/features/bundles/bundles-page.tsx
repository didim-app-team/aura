import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ConfigFieldsEditor } from '@/components/config-fields-editor';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { EgressHostsField } from '@/components/egress-hosts-field';
import { useAdminApi } from '@/hooks/use-admin-api';
import { formatEgressText, parseEgressText } from '@/lib/egress-hosts';
import { putBundle, sha256Checksum } from '@/lib/bundle-upload';
import { readConfigDefaultsFromBundle } from '@/lib/bundle-config-defaults';
import { readConfigSchemaFromBundle } from '@/lib/bundle-inputs';
import {
  buildConfigPayload,
  fieldsFromConfig,
  fieldsFromSource,
  inputCapabilities,
  type ConfigField,
} from '@/lib/config-fields';
import {
  DEFAULT_A2A_CONFIG,
  DEFAULT_CREATE_AGENT_CONFIG,
  DEFAULT_STREAMABLE_HTTP_CONFIG,
  shouldSeedA2aConfig,
  shouldSeedCreateAgentConfig,
  shouldSeedStreamableHttpConfig,
} from '@/lib/config-defaults';
import { discoverA2aEndpoint } from '@/lib/a2a-card';
import type { ConfigEntry } from '@/lib/config-entries';
import { shortId } from '@/lib/display';
import { formatApiError } from '@/lib/errors';
import {
  ENTRYPOINT_A2A,
  ENTRYPOINT_CREATE_AGENT,
  ENTRYPOINT_CUSTOM,
  ENTRYPOINT_MAIN_FACTORY,
  ENTRYPOINT_STREAMABLE_HTTP,
  defaultEntrypoint,
  entrypointMode,
  entrypointPresets,
  normalizeEntrypointForKind,
} from '@/lib/entrypoint-presets';
import {
  createCustomSourceSchema,
  createPlatformA2aSchema,
  createPlatformCreateAgentSchema,
  createPlatformStreamableHttpSchema,
  createSourceSchema,
  type CreateSourceInput,
} from '@/lib/schemas';
import { scaffoldFor } from '@/lib/scaffold';
import { copyOverlaysBetweenSources } from '@/lib/copy-overlays';
import {
  prefillFromSource,
  type SourceDetail,
} from '@/lib/source-prefill';
import { useSession } from '@/stores/session';
import { useToast } from '@/stores/toast';

type FormValues = Omit<
  CreateSourceInput,
  'config' | 'checksum' | 'bundle_uri' | 'runtime'
> & {
  checksum: string;
  bundle_uri: string;
  function: string;
  runtime: 'nodejs' | 'python' | 'custom';
};

export function BundlesPage() {
  const api = useAdminApi();
  const tenantId = useSession((s) => s.tenantId);
  const pushToast = useToast((s) => s.push);
  const qc = useQueryClient();
  const [searchParams] = useSearchParams();
  const fromId = searchParams.get('from') || '';
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [activateOpen, setActivateOpen] = useState(false);
  const [egressText, setEgressText] = useState('');
  const [prefillBanner, setPrefillBanner] = useState<string | null>(null);
  const [copyOverlays, setCopyOverlays] = useState(true);
  const [overlayCopyError, setOverlayCopyError] = useState<string | null>(null);
  // One Config table: plain key/values + described fields (input items) — config-fields.ts.
  const [entries, setEntries] = useState<ConfigField[]>(() =>
    fieldsFromConfig(DEFAULT_CREATE_AGENT_CONFIG)
  );
  const appliedFrom = useRef<string | null>(null);
  const form = useForm<FormValues>({
    defaultValues: {
      kind: 'agent',
      name: '',
      version: '1.0.0',
      entrypoint: defaultEntrypoint('agent'),
      function: 'aura-agent-invoke-',
      bundle_uri: '',
      checksum: '',
      runtime: 'nodejs',
    },
  });
  const bundleUri = form.watch('bundle_uri');
  const checksum = form.watch('checksum');
  const runtime = form.watch('runtime');
  const kind = form.watch('kind');
  const entrypoint = form.watch('entrypoint');
  const isCustom = runtime === 'custom';
  const epMode = entrypointMode(entrypoint || '', kind);
  const epPresets = entrypointPresets(kind);
  const isCreateAgent =
    !isCustom && kind === 'agent' && epMode === ENTRYPOINT_CREATE_AGENT;
  const isA2a = !isCustom && kind === 'agent' && epMode === ENTRYPOINT_A2A;
  const isStreamableHttp =
    !isCustom && kind === 'mcp' && epMode === ENTRYPOINT_STREAMABLE_HTTP;
  const needsBundleFile = !isCustom && !isCreateAgent && !isA2a && !isStreamableHttp;
  const fieldCaps = inputCapabilities(kind, runtime);

  const fromSource = useQuery({
    queryKey: ['source', tenantId, fromId],
    enabled: !!tenantId && !!fromId,
    queryFn: async () => {
      const r = await api.get<{ source: SourceDetail }>(
        `/v1/sources/${encodeURIComponent(fromId)}`
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.source;
    },
  });

  const fromOverlays = useQuery({
    queryKey: ['overlays', tenantId, fromId],
    enabled: !!tenantId && !!fromId,
    queryFn: async () => {
      const r = await api.get<{ overlays: { principal_id: string }[] }>(
        `/v1/sources/${encodeURIComponent(fromId)}/overlays`
      );
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body.overlays || [];
    },
  });
  const overlayCount = fromOverlays.data?.length ?? 0;

  useEffect(() => {
    if (!fromId || !fromSource.data) return;
    if (appliedFrom.current === fromId) return;
    appliedFrom.current = fromId;
    const { form: next, config, banner } = prefillFromSource(fromSource.data);
    form.reset(next);
    setEntries(
      fieldsFromSource(config, fromSource.data.inputs, fromSource.data.secret_refs || null)
    );
    setEgressText(formatEgressText(fromSource.data.egress_hosts));
    setFile(null);
    setCreatedId(null);
    setStatus(null);
    setOverlayCopyError(null);
    setCopyOverlays(true);
    setPrefillBanner(banner);
  }, [fromId, fromSource.data, form]);

  async function onFileChosen(next: File | null) {
    setFile(next);
    form.setValue('bundle_uri', '');
    form.setValue('checksum', '');
    setStatus(null);
    setCreatedId(null);
    if (!next) return;
    setStatus(`hashing ${next.name}…`);
    try {
      const digest = await sha256Checksum(next);
      form.setValue('checksum', digest);
      const ep = form.getValues('entrypoint');
      // main:factory / Custom: developer defaults from zip — not platform markers.
      if (
        ep !== ENTRYPOINT_CREATE_AGENT &&
        ep !== ENTRYPOINT_STREAMABLE_HTTP &&
        ep !== ENTRYPOINT_A2A
      ) {
        const defaults = await readConfigDefaultsFromBundle(next);
        const schema = await readConfigSchemaFromBundle(next);
        if (schema) {
          setEntries(fieldsFromSource(defaults || {}, schema, null));
          setStatus(
            `checksum ready · ${next.name} · ${schema.length} described fields from config.schema.json`
          );
          return;
        }
        if (defaults) {
          setEntries(fieldsFromConfig(defaults));
          setStatus(`checksum ready · ${next.name} · Config from config.defaults.json`);
          return;
        }
      }
      setStatus(`checksum ready · ${next.name}`);
    } catch (err) {
      setStatus(String(err));
    }
  }

  function onRuntimeChange(next: FormValues['runtime']) {
    form.setValue('runtime', next);
    setCreatedId(null);
    setStatus(null);
    if (next === 'custom') {
      setFile(null);
      form.setValue('bundle_uri', '');
      form.setValue('checksum', '');
      const current = form.getValues('function');
      if (!current || current.includes(':')) {
        form.setValue(
          'function',
          kind === 'mcp' ? 'aura-mcp-invoke-' : 'aura-agent-invoke-'
        );
      }
    } else if (
      !form.getValues('entrypoint') ||
      !form.getValues('entrypoint').includes(':')
    ) {
      form.setValue('entrypoint', defaultEntrypoint(kind));
    }
  }

  function maybeSeedCreateAgentConfig(
    nextKind: FormValues['kind'],
    nextEntrypoint: string,
    currentEntries: ConfigEntry[] = entries
  ) {
    if (
      shouldSeedCreateAgentConfig({
        kind: nextKind,
        entrypoint: nextEntrypoint,
        entries: currentEntries,
      })
    ) {
      setEntries(fieldsFromConfig(DEFAULT_CREATE_AGENT_CONFIG));
    }
  }

  function maybeSeedA2aConfig(
    nextKind: FormValues['kind'],
    nextEntrypoint: string,
    currentEntries: ConfigEntry[] = entries
  ) {
    if (
      shouldSeedA2aConfig({
        kind: nextKind,
        entrypoint: nextEntrypoint,
        entries: currentEntries,
      })
    ) {
      setEntries(fieldsFromConfig(DEFAULT_A2A_CONFIG));
    }
  }

  function maybeSeedStreamableHttpConfig(
    nextKind: FormValues['kind'],
    nextEntrypoint: string,
    currentEntries: ConfigEntry[] = entries
  ) {
    if (
      shouldSeedStreamableHttpConfig({
        kind: nextKind,
        entrypoint: nextEntrypoint,
        entries: currentEntries,
      })
    ) {
      setEntries(fieldsFromConfig(DEFAULT_STREAMABLE_HTTP_CONFIG));
    }
  }

  function onKindChange(next: FormValues['kind']) {
    form.setValue('kind', next);
    setCreatedId(null);
    setStatus(null);
    const ep = normalizeEntrypointForKind(form.getValues('entrypoint'), next);
    form.setValue('entrypoint', ep);
    if (ep === ENTRYPOINT_STREAMABLE_HTTP) {
      setFile(null);
      form.setValue('bundle_uri', '');
      form.setValue('checksum', '');
      maybeSeedStreamableHttpConfig(next, ep, [{ key: '', value: '' }]);
    } else if (ep === ENTRYPOINT_A2A) {
      setFile(null);
      form.setValue('bundle_uri', '');
      form.setValue('checksum', '');
      maybeSeedA2aConfig(next, ep, [{ key: '', value: '' }]);
    } else if (next === 'mcp' || ep === ENTRYPOINT_MAIN_FACTORY) {
      // Factory cfg SoT = zip config.defaults.json — clear platform seeds.
      setEntries(fieldsFromConfig({}));
    } else {
      maybeSeedCreateAgentConfig(next, ep, [{ key: '', value: '' }]);
    }
    if (runtime === 'custom') {
      const current = form.getValues('function');
      if (
        !current ||
        current === 'aura-agent-invoke-' ||
        current === 'aura-mcp-invoke-' ||
        current === 'aura-mcp-invoke-rpc-'
      ) {
        form.setValue(
          'function',
          next === 'mcp' ? 'aura-mcp-invoke-' : 'aura-agent-invoke-'
        );
      }
    }
  }

  function onEntrypointPresetChange(preset: string) {
    setCreatedId(null);
    setStatus(null);
    if (preset === ENTRYPOINT_CUSTOM) {
      const current = form.getValues('entrypoint');
      if (
        current === ENTRYPOINT_CREATE_AGENT ||
        current === ENTRYPOINT_A2A ||
        current === ENTRYPOINT_STREAMABLE_HTTP ||
        current === ENTRYPOINT_MAIN_FACTORY
      ) {
        form.setValue('entrypoint', '');
      }
      setEntries(fieldsFromConfig({}));
      return;
    }
    form.setValue('entrypoint', preset);
    if (preset === ENTRYPOINT_CREATE_AGENT) {
      setFile(null);
      form.setValue('bundle_uri', '');
      form.setValue('checksum', '');
      maybeSeedCreateAgentConfig(kind, ENTRYPOINT_CREATE_AGENT, [
        { key: '', value: '' },
      ]);
      return;
    }
    if (preset === ENTRYPOINT_STREAMABLE_HTTP) {
      setFile(null);
      form.setValue('bundle_uri', '');
      form.setValue('checksum', '');
      maybeSeedStreamableHttpConfig(kind, ENTRYPOINT_STREAMABLE_HTTP, [
        { key: '', value: '' },
      ]);
      return;
    }
    if (preset === ENTRYPOINT_A2A) {
      setFile(null);
      form.setValue('bundle_uri', '');
      form.setValue('checksum', '');
      maybeSeedA2aConfig(kind, ENTRYPOINT_A2A, [{ key: '', value: '' }]);
      return;
    }
    if (preset === ENTRYPOINT_MAIN_FACTORY) {
      // Wait for Bundle upload → config.defaults.json (not platform cfg).
      setEntries(fieldsFromConfig({}));
    }
  }

  async function maybeCopyOverlays(toId: string): Promise<{
    overlaysCopied: number;
    overlayCopyError: string | null;
  }> {
    if (!fromId || !copyOverlays || overlayCount <= 0) {
      return { overlaysCopied: 0, overlayCopyError: null };
    }
    setStatus('copying overlays…');
    try {
      const n = await copyOverlaysBetweenSources(api, fromId, toId);
      return { overlaysCopied: n, overlayCopyError: null };
    } catch (err) {
      return { overlaysCopied: 0, overlayCopyError: formatApiError(err) };
    }
  }

  const register = useMutation({
    mutationFn: async (raw: FormValues) => {
      // Described fields → inputs (every kind); secret → secret_refs (mcp nodejs|python only).
      const built = buildConfigPayload(entries, inputCapabilities(raw.kind, raw.runtime));
      if (!built.ok) throw new Error(built.error);
      const config = built.value.config;
      const egressHosts = parseEgressText(egressText);
      const optionalFields: {
        inputs?: unknown[];
        secret_refs?: Record<string, string>;
        egress_hosts?: string[];
      } = {
        ...(egressHosts.length ? { egress_hosts: egressHosts } : {}),
        ...(built.value.inputs ? { inputs: built.value.inputs } : {}),
        ...(built.value.secret_refs ? { secret_refs: built.value.secret_refs } : {}),
      };
      setOverlayCopyError(null);

      let createdBody: { source?: { id?: string; checksum?: string; bundle_uri?: string } };

      if (raw.runtime === 'custom') {
        setStatus('creating pending custom source…');
        const parsed = createCustomSourceSchema.parse({
          kind: raw.kind,
          name: raw.name,
          version: raw.version,
          function: raw.function,
          runtime: 'custom',
          config,
          ...optionalFields,
        });
        const created = await api.post<{ source?: { id?: string; checksum?: string; bundle_uri?: string } }>(
          '/v1/sources',
          parsed
        );
        if (created.status >= 400) throw new Error(formatApiError(created));
        if (created.body.source?.checksum) {
          form.setValue('checksum', created.body.source.checksum);
        }
        if (created.body.source?.bundle_uri) {
          form.setValue('bundle_uri', created.body.source.bundle_uri);
        }
        createdBody = created.body;
      } else if (raw.entrypoint === ENTRYPOINT_CREATE_AGENT) {
        setStatus('creating pending createAgent source…');
        setFile(null);
        const parsed = createPlatformCreateAgentSchema.parse({
          kind: 'agent',
          name: raw.name,
          version: raw.version,
          entrypoint: ENTRYPOINT_CREATE_AGENT,
          runtime: raw.runtime === 'python' ? 'python' : 'nodejs',
          config,
          ...optionalFields,
        });
        const created = await api.post<{
          source?: { id?: string; checksum?: string; bundle_uri?: string };
        }>('/v1/sources', parsed);
        if (created.status >= 400) throw new Error(formatApiError(created));
        if (created.body.source?.checksum) {
          form.setValue('checksum', created.body.source.checksum);
        }
        if (created.body.source?.bundle_uri) {
          form.setValue('bundle_uri', created.body.source.bundle_uri);
        }
        createdBody = created.body;
      } else if (raw.entrypoint === ENTRYPOINT_A2A) {
        setStatus('creating pending a2a source…');
        setFile(null);
        const parsed = createPlatformA2aSchema.parse({
          kind: 'agent',
          name: raw.name,
          version: raw.version,
          entrypoint: ENTRYPOINT_A2A,
          runtime: raw.runtime === 'python' ? 'python' : 'nodejs',
          config,
          ...optionalFields,
        });
        const created = await api.post<{
          source?: { id?: string; checksum?: string; bundle_uri?: string };
        }>('/v1/sources', parsed);
        if (created.status >= 400) throw new Error(formatApiError(created));
        if (created.body.source?.checksum) {
          form.setValue('checksum', created.body.source.checksum);
        }
        if (created.body.source?.bundle_uri) {
          form.setValue('bundle_uri', created.body.source.bundle_uri);
        }
        createdBody = created.body;
      } else if (raw.entrypoint === ENTRYPOINT_STREAMABLE_HTTP) {
        setStatus('creating pending streamableHttp source…');
        setFile(null);
        const parsed = createPlatformStreamableHttpSchema.parse({
          kind: 'mcp',
          name: raw.name,
          version: raw.version,
          entrypoint: ENTRYPOINT_STREAMABLE_HTTP,
          runtime: raw.runtime === 'python' ? 'python' : 'nodejs',
          config,
          ...optionalFields,
        });
        const created = await api.post<{
          source?: { id?: string; checksum?: string; bundle_uri?: string };
        }>('/v1/sources', parsed);
        if (created.status >= 400) throw new Error(formatApiError(created));
        if (created.body.source?.checksum) {
          form.setValue('checksum', created.body.source.checksum);
        }
        if (created.body.source?.bundle_uri) {
          form.setValue('bundle_uri', created.body.source.bundle_uri);
        }
        createdBody = created.body;
      } else {
        if (!file) throw new Error('choose a bundle file first');
        let digest = raw.checksum;
        if (!digest) {
          digest = await sha256Checksum(file);
          form.setValue('checksum', digest);
        }

        setStatus('presigning…');
        const signed = await api.post<{
          upload_url: string;
          upload_path?: string;
          bundle_uri: string;
          headers: Record<string, string>;
        }>('/v1/bundles/presign', {
          kind: raw.kind,
          name: raw.name,
          version: raw.version,
        });
        if (signed.status >= 400) throw new Error(formatApiError(signed));
        form.setValue('bundle_uri', signed.body.bundle_uri);

        setStatus('uploading…');
        // upload_path = same-origin nginx `/s3/` proxy (upload_url's S3 host is cluster-internal).
        await putBundle(
          signed.body.upload_path || signed.body.upload_url,
          file,
          signed.body.headers || {}
        );

        setStatus('creating pending source…');
        const parsed = createSourceSchema.parse({
          kind: raw.kind,
          name: raw.name,
          version: raw.version,
          entrypoint: raw.entrypoint,
          bundle_uri: signed.body.bundle_uri,
          checksum: digest,
          runtime: raw.runtime,
          config,
          ...optionalFields,
        });
        const created = await api.post<{ source?: { id?: string } }>('/v1/sources', parsed);
        if (created.status >= 400) throw new Error(formatApiError(created));
        createdBody = created.body;
      }

      const id = createdBody.source?.id;
      const copy = id
        ? await maybeCopyOverlays(id)
        : { overlaysCopied: 0, overlayCopyError: null };
      return { ...createdBody, ...copy };
    },
    onSuccess: (body) => {
      const id = body?.source?.id || null;
      setCreatedId(id);
      setOverlayCopyError(body.overlayCopyError);
      let msg = id
        ? `pending source created · ${shortId(id)}`
        : 'pending source created';
      if (body.overlaysCopied > 0) {
        msg = `${msg} · ${body.overlaysCopied} overlays copied`;
      }
      setStatus(msg);
      pushToast(msg, 'success');
      if (body.overlayCopyError) {
        pushToast(`Overlay copy failed: ${body.overlayCopyError}`, 'error');
        setStatus(`${msg} · overlay copy failed`);
      }
      qc.invalidateQueries({ queryKey: ['sources', tenantId] });
    },
    onError: (err) => {
      const msg = formatApiError(err);
      setStatus(msg);
      pushToast(msg, 'error');
    },
  });

  const retryOverlayCopy = useMutation({
    mutationFn: async () => {
      if (!createdId || !fromId) throw new Error('missing source ids');
      setOverlayCopyError(null);
      return copyOverlaysBetweenSources(api, fromId, createdId);
    },
    onSuccess: (n) => {
      const msg = `${n} overlays copied`;
      setStatus((prev) => `${prev || 'pending'} · ${msg}`);
      pushToast(msg, 'success');
      setOverlayCopyError(null);
    },
    onError: (e) => {
      const msg = formatApiError(e);
      setOverlayCopyError(msg);
      pushToast(`Overlay copy failed: ${msg}`, 'error');
    },
  });

  const activate = useMutation({
    mutationFn: async (id: string) => {
      const r = await api.post(`/v1/sources/${id}/activate`);
      if (r.status >= 400) throw new Error(formatApiError(r));
      return r.body;
    },
    onSuccess: () => {
      pushToast('Source activated', 'success');
      setActivateOpen(false);
      setStatus((prev) => `${prev || 'pending'} · activated`);
      qc.invalidateQueries({ queryKey: ['sources', tenantId] });
    },
    onError: (e) => pushToast(formatApiError(e), 'error'),
  });

  if (!tenantId) {
    return <p className="text-sm text-neutral-600">Select a tenant first.</p>;
  }

  const functionHint =
    kind === 'mcp'
      ? 'aura-mcp-invoke-… or aura-mcp-invoke-rpc-…'
      : 'aura-agent-invoke-…';
  const scaffold = !isCustom ? scaffoldFor(kind, runtime) : null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>Bundle registration</CardTitle>
        {scaffold ? (
          <a
            id="btn-download-scaffold"
            href={scaffold.href}
            download={scaffold.file}
            className="inline-flex h-8 items-center justify-center rounded-md border border-neutral-300 bg-white px-3 text-xs font-medium hover:bg-neutral-50"
            title={`Includes ${scaffold.depsFile} for local install`}
          >
            Download scaffold (.zip)
          </a>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        {fromId && fromSource.isError ? (
          <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            Could not load source for New version: {formatApiError(fromSource.error)}
          </p>
        ) : null}
        {prefillBanner ? (
          <div
            id="prefill-banner"
            className="space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950"
          >
            <p>{prefillBanner}</p>
            {overlayCount > 0 ? (
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  id="copy-overlays"
                  type="checkbox"
                  checked={copyOverlays}
                  onChange={(e) => setCopyOverlays(e.target.checked)}
                />
                Copy {overlayCount} overlay{overlayCount === 1 ? '' : 's'} (config +
                secrets_ref)
              </label>
            ) : fromId && fromOverlays.isSuccess ? (
              <p className="text-xs text-amber-800/80">No overlays on source version.</p>
            ) : null}
          </div>
        ) : null}
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Kind" id="src-kind">
            <select
              id="src-kind"
              className="h-9 w-full rounded-md border px-2 text-sm"
              value={kind}
              onChange={(e) =>
                onKindChange(e.target.value as FormValues['kind'])
              }
            >
              <option value="agent">agent</option>
              <option value="mcp">mcp</option>
            </select>
          </Field>
          <Field label="Runtime" id="src-runtime">
            <select
              id="src-runtime"
              className="h-9 w-full rounded-md border px-2 text-sm"
              value={runtime}
              onChange={(e) => onRuntimeChange(e.target.value as FormValues['runtime'])}
            >
              <option value="nodejs">nodejs</option>
              <option value="python">python</option>
              <option value="custom">custom</option>
            </select>
          </Field>
          <Field label="Name" id="src-name">
            <Input id="src-name" {...form.register('name')} />
          </Field>
          <Field label="Version" id="src-version">
            <Input id="src-version" {...form.register('version')} />
          </Field>
          {isCustom ? (
            <Field label="Function name" id="src-function">
              <Input
                id="src-function"
                placeholder={functionHint}
                {...form.register('function')}
              />
            </Field>
          ) : (
            <div className="space-y-2">
              <Field label="Entrypoint" id="src-entrypoint-mode">
                <select
                  id="src-entrypoint-mode"
                  className="h-9 w-full rounded-md border px-2 text-sm"
                  value={epMode}
                  onChange={(e) => onEntrypointPresetChange(e.target.value)}
                >
                  {epPresets.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </Field>
              {epMode === ENTRYPOINT_CUSTOM ? (
                <Field label="Custom entrypoint" id="src-entrypoint">
                  <Input
                    id="src-entrypoint"
                    placeholder="path/to/module:attr"
                    {...form.register('entrypoint')}
                  />
                </Field>
              ) : (
                <input type="hidden" {...form.register('entrypoint')} />
              )}
              {epMode === ENTRYPOINT_CREATE_AGENT ? (
                <p className="text-xs text-neutral-500">
                  Platform LangChain path — cfg only; no zip / Garage upload.
                </p>
              ) : null}
              {epMode === ENTRYPOINT_A2A ? (
                <div className="space-y-2">
                  <p className="text-xs text-neutral-500">
                    Shared <span className="font-mono">agent_invoke</span> opens{' '}
                    <span className="font-mono">config.a2a_endpoint</span> — fill the
                    JSON-RPC URL or discover it from the Agent Card. No zip / Garage.
                    Auth uses <span className="font-mono">a2a_secrets_ref</span> only.
                  </p>
                  <Button
                    id="btn-a2a-discover"
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      const card =
                        entries.find((e) => e.key === 'a2a_card_url')?.value ||
                        entries.find((e) => e.key === 'a2a_endpoint')?.value ||
                        '';
                      const got = await discoverA2aEndpoint(card);
                      if (!got.endpoint) {
                        setStatus(
                          `Agent Card discovery failed (${got.error || 'unknown'}) — keep manual a2a_endpoint`
                        );
                        return;
                      }
                      setEntries((prev) => {
                        const next = prev.map((e) =>
                          e.key === 'a2a_endpoint' ? { ...e, value: got.endpoint || '' } : e
                        );
                        if (!next.some((e) => e.key === 'a2a_endpoint')) {
                          next.push({
                            key: 'a2a_endpoint',
                            value: got.endpoint || '',
                            type: 'auto',
                            secretRef: '',
                          });
                        }
                        return next;
                      });
                      setStatus(`Agent Card JSON-RPC URL → ${got.endpoint}`);
                    }}
                  >
                    Fill endpoint from Agent Card
                  </Button>
                </div>
              ) : null}
              {epMode === ENTRYPOINT_STREAMABLE_HTTP ? (
                <p className="text-xs text-neutral-500">
                  Shared <span className="font-mono">aura-mcp-invoke-rpc</span> opens{' '}
                  <span className="font-mono">config.mcp_endpoint</span> — fill endpoint;
                  no zip / Garage.
                </p>
              ) : null}
              {epMode === ENTRYPOINT_MAIN_FACTORY ? (
                <p className="text-xs text-neutral-500">
                  Loads bundle <span className="font-mono">factory</span> →{' '}
                  <span className="font-mono">runTurn</span>. Config seeds from zip{' '}
                  <span className="font-mono">config.defaults.json</span> on upload.
                </p>
              ) : null}
            </div>
          )}
          {needsBundleFile ? (
            <div className="space-y-1">
              <Label htmlFor="src-file">Bundle file</Label>
              <Input
                id="src-file"
                type="file"
                accept=".zip,.js,.py,application/zip"
                onChange={(e) => onFileChosen(e.target.files?.[0] || null)}
              />
              <p className="text-xs text-neutral-500">
                Prefer a source zip (e.g. <span className="font-mono">main.js</span> +{' '}
                <span className="font-mono">lib/</span>). No{' '}
                <span className="font-mono">node_modules</span>. Single{' '}
                <span className="font-mono">.js</span>/<span className="font-mono">.py</span>{' '}
                still works.
              </p>
            </div>
          ) : isCustom ? (
            <p className="self-end text-xs text-neutral-500 md:col-span-1">
              custom uses <span className="font-mono">source_meta.function</span> — no
              entrypoint / zip / Garage.
            </p>
          ) : isStreamableHttp ? (
            <p className="self-end text-xs text-neutral-500 md:col-span-1">
              <span className="font-mono">aura:streamableHttp</span> — server markers
              only · set <span className="font-mono">mcp_endpoint</span>.
            </p>
          ) : isA2a ? (
            <p className="self-end text-xs text-neutral-500 md:col-span-1">
              <span className="font-mono">aura:a2a</span> — server markers only · set{' '}
              <span className="font-mono">a2a_endpoint</span>.
            </p>
          ) : (
            <p className="self-end text-xs text-neutral-500 md:col-span-1">
              <span className="font-mono">aura:createAgent</span> — server markers only
              · no zip upload.
            </p>
          )}
        </div>
        {!isCustom ? (
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="src-checksum">Checksum</Label>
              <Input
                id="src-checksum"
                readOnly
                value={checksum || ''}
                placeholder={
                  isCreateAgent || isA2a || isStreamableHttp
                    ? 'filled by server'
                    : 'filled from file'
                }
                className="bg-neutral-50 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="src-bundle-uri">Bundle location</Label>
              <Input
                id="src-bundle-uri"
                readOnly
                value={bundleUri || ''}
                placeholder={
                  isCreateAgent
                    ? 'platform://createAgent/…'
                    : isA2a
                      ? 'platform://a2a/…'
                      : isStreamableHttp
                        ? 'platform://streamable-http/…'
                        : 'filled on register'
                }
                className="bg-neutral-50 font-mono text-xs"
              />
            </div>
          </div>
        ) : null}
        <EgressHostsField id="src-egress-hosts" value={egressText} onChange={setEgressText} />
        <ConfigFieldsEditor id="src-config" fields={entries} onChange={setEntries} caps={fieldCaps} />
        <div className="flex flex-wrap gap-2">
          <Button
            id="btn-presign"
            type="button"
            disabled={(needsBundleFile && !file) || register.isPending}
            onClick={form.handleSubmit((v) => register.mutate(v))}
          >
            {register.isPending
              ? 'Working…'
              : needsBundleFile
                ? 'Upload & create pending'
                : 'Create pending'}
          </Button>
        </div>
        {status && <p className="text-sm text-neutral-700">{status}</p>}
        {createdId ? (
          <div className="space-y-2 rounded-md border border-neutral-200 bg-neutral-50 p-3">
            {overlayCopyError ? (
              <div className="flex flex-wrap items-center gap-2 text-sm text-red-700">
                <span>Overlay copy failed: {overlayCopyError}</span>
                <Button
                  id="btn-retry-overlay-copy"
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={retryOverlayCopy.isPending || !fromId}
                  onClick={() => retryOverlayCopy.mutate()}
                >
                  {retryOverlayCopy.isPending ? 'Retrying…' : 'Retry copy'}
                </Button>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                id="btn-activate-now"
                type="button"
                disabled={activate.isPending}
                onClick={() => setActivateOpen(true)}
              >
                Activate now
              </Button>
              <Link
                to={`/sources?focus=${encodeURIComponent(createdId)}&status=pending`}
                className="inline-flex h-9 items-center rounded-md border border-neutral-300 bg-white px-4 text-sm hover:bg-neutral-50"
              >
                Go to Sources
              </Link>
            </div>
          </div>
        ) : null}
        <p className="text-xs text-neutral-500">
          {isCustom
            ? 'Flow: function (allowlisted prefix) → pending · entrypoint=null → Activate (no Garage).'
            : isCreateAgent
              ? 'Flow: agent + aura:createAgent + cfg → pending (server markers) → Activate (no Garage).'
              : isA2a
                ? 'Flow: agent + aura:a2a + a2a_endpoint → pending (server markers) → Activate (no Garage) · its external address is added for you.'
                : isStreamableHttp
                  ? 'Flow: mcp + aura:streamableHttp + mcp_endpoint → pending (server markers) → Activate (no Garage) · its external address is added for you.'
                  : 'Flow: Download scaffold → zip (include config.defaults.json) → upload → Config auto-fill → Activate.'}
        </p>
        <ConfirmDialog
          open={activateOpen}
          title="Activate source?"
          description={
            <div className="space-y-1">
              <p>
                Activate pending source{' '}
                <span className="font-mono text-xs">{shortId(createdId || '')}</span>
              </p>
              {checksum ? (
                <p className="font-mono text-xs text-neutral-500">{checksum}</p>
              ) : null}
            </div>
          }
          confirmLabel="Activate"
          confirming={activate.isPending}
          onCancel={() => !activate.isPending && setActivateOpen(false)}
          onConfirm={() => {
            if (createdId) activate.mutate(createdId);
          }}
        />
      </CardContent>
    </Card>
  );
}

function Field({
  label,
  id,
  children,
}: {
  label: string;
  id: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}
