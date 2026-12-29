'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = __dirname;
const design = fs.readFileSync(path.join(root, 'DESIGN.md'), 'utf8');
const pkg = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
const api = fs.readFileSync(path.join(root, 'src/lib/api.ts'), 'utf8');
const schemas = fs.readFileSync(path.join(root, 'src/lib/schemas.ts'), 'utf8');
const shell = fs.readFileSync(path.join(root, 'src/app/shell.tsx'), 'utf8');
const overlays = fs.readFileSync(
  path.join(root, 'src/features/overlays/overlays-page.tsx'),
  'utf8'
);

assert.ok(/Aura Admin/.test(shell), 'brand Aura in shell');
assert.ok(/active-tenant|tenant-banner/.test(shell), 'tenant banner required');
assert.ok(/header-tenant-select/.test(shell), 'header tenant switcher');
assert.ok(/ToastHost/.test(shell), 'toast host in shell');
assert.ok(/queryKey:\s*\['tenants'\]/.test(shell) || /enabled: !!bearer/.test(shell), 'tenants auto-fetch');
const bundlesPage = fs.readFileSync(
  path.join(root, 'src/features/bundles/bundles-page.tsx'),
  'utf8'
);
assert.ok(/btn-presign|Bundles|presign/.test(bundlesPage), 'bundle flow controls');
assert.ok(
  /ENTRYPOINT_STREAMABLE_HTTP|aura:streamableHttp/.test(bundlesPage),
  'bundles streamableHttp platform path'
);
assert.ok(
  /createPlatformStreamableHttpSchema/.test(bundlesPage),
  'bundles streamableHttp schema path'
);
const entrypointPresets = fs.readFileSync(
  path.join(root, 'src/lib/entrypoint-presets.ts'),
  'utf8'
);
assert.ok(
  /ENTRYPOINT_STREAMABLE_HTTP/.test(entrypointPresets) &&
    /aura:streamableHttp/.test(entrypointPresets),
  'entrypoint presets include streamableHttp'
);
assert.ok(
  /ENTRYPOINT_A2A/.test(entrypointPresets) && /aura:a2a/.test(entrypointPresets),
  'entrypoint presets include a2a'
);
assert.ok(
  /ENTRYPOINT_A2A|aura:a2a/.test(bundlesPage),
  'bundles a2a platform path'
);
assert.ok(/createPlatformA2aSchema/.test(bundlesPage), 'bundles a2a schema path');
assert.ok(/ov-visibility/.test(overlays) && /visibility/.test(overlays), 'overlay visibility field');
assert.ok(!/SecretsRefField/.test(overlays), 'overlay has no legacy secrets_ref field');
assert.ok(!/secret_value|plaintext|api_key/.test(overlays), 'no plaintext secret inputs');
assert.ok(!/type="password"[^>]*id="ov-/.test(overlays), 'no overlay secret value password field');
assert.ok(/ov-source/.test(overlays) && /select/.test(overlays), 'overlay source is select');
assert.ok(!/source_meta id/.test(overlays), 'no raw source_meta id label');
assert.ok(/formatSourceLabel|Sources/.test(overlays) || /select source/.test(overlays), 'source picker labels');
assert.ok(/Drawer|drawer/.test(overlays), 'overlay edit uses drawer');
assert.ok(/openEdit|New overlay|Edit overlay/.test(overlays), 'overlay list + edit/create');
assert.ok(/searchParams|source=/.test(overlays), 'overlay reads ?source=');
assert.ok(/ConfigEntriesEditor/.test(overlays), 'overlay uses config entries editor');
assert.ok(!/Config JSON/.test(overlays), 'overlay has no raw Config JSON label');
assert.ok(/ConfirmDialog/.test(overlays), 'overlay delete uses ConfirmDialog');
assert.ok(!/id="ov-reason"/.test(overlays), 'no always-visible overlay reason field');

const sourcesPage = fs.readFileSync(
  path.join(root, 'src/features/sources/sources-page.tsx'),
  'utf8'
);
assert.ok(/\/overlays\?source=/.test(sourcesPage), 'sources link to overlays');
assert.ok(/\/bundles\?from=/.test(sourcesPage), 'sources New version → Bundles ?from=');
assert.ok(/btn-create-source[\s\S]*to="\/bundles"|to="\/bundles"[\s\S]*Create/.test(sourcesPage), 'sources Create → Bundles');
assert.ok(/btn-download-bundle|triggerBundleDownload/.test(sourcesPage), 'sources Download bundle');
assert.ok(/ConfirmDialog/.test(sourcesPage), 'sources activate/retire ConfirmDialog');
assert.ok(!/id="retire-reason"/.test(sourcesPage), 'no always-visible retire reason field');
assert.ok(/formatApiError/.test(sourcesPage), 'sources uses formatApiError');
assert.ok(/filter-status|statusFilter/.test(sourcesPage), 'sources status filter');
assert.ok(/Timeline|source-versions/.test(sourcesPage), 'sources version timeline');
{
  const timelineDrawer = (sourcesPage.match(/<Drawer[\s\S]*?<\/Drawer>/g) || []).find((d) =>
    d.includes('Timeline · ')
  );
  assert.ok(timelineDrawer, 'sources timeline opens in a Drawer');
  assert.ok(/onClose=\{\(\) => setTimeline\(null\)\}/.test(timelineDrawer), 'timeline Drawer closes');
  assert.ok(/versions\.data/.test(timelineDrawer), 'timeline Drawer lists versions');
  assert.strictEqual((sourcesPage.match(/<Card>/g) || []).length, 1, 'no timeline Card below the sources table');
  assert.ok(!/<CardTitle>\s*Timeline/.test(sourcesPage), 'timeline is not a Card');
  assert.ok(/label: 'Timeline', onSelect: \(\) => setTimeline\(/.test(sourcesPage), 'timeline opens from the row menu');
  assert.ok(
    /versions\.isError \? \([\s\S]*?formatApiError\(versions\.error\)[\s\S]*?\) : [\s\S]*?Loading…[\s\S]*?No versions\./.test(timelineDrawer),
    'timeline Drawer shows error, loading, or empty state exclusively'
  );
}

const auditPage = fs.readFileSync(
  path.join(root, 'src/features/audit/audit-page.tsx'),
  'utf8'
);
assert.ok(/action: appliedAction|action:/.test(auditPage), 'audit sends action query');
assert.ok(/resourceLink|\/sources\?focus=|\/overlays\?source=/.test(auditPage), 'audit deep links');
assert.ok(
  /\[&_td\]:pr-4/.test(auditPage) && /\[&_th\]:pr-4/.test(auditPage),
  'audit table column gap matches Sources th/td right padding'
);
assert.ok(
  /\[&_td:last-child\]:pr-0/.test(auditPage),
  'audit table last column excludes right padding'
);
assert.ok(/\{row\.at\}/.test(auditPage), 'audit at stays the API ISO string');
assert.ok(/pr-4/.test(design) && /Audit 표/.test(design), 'DESIGN documents Audit table column gap');
{
  const adminUiDoc = fs.readFileSync(
    path.join(root, '../../deploy/docs/admin-ui.md'),
    'utf8'
  );
  assert.ok(
    /Audit[\s\S]*pr-4|열 간격/.test(adminUiDoc) || /열 간격은 Sources/.test(adminUiDoc),
    'admin-ui.md documents Audit table column gap'
  );
}

const confirmDialog = fs.readFileSync(
  path.join(root, 'src/components/confirm-dialog.tsx'),
  'utf8'
);
assert.ok(/requireReason/.test(confirmDialog), 'confirm dialog supports reason');
assert.ok(/formatApiError/.test(
  fs.readFileSync(path.join(root, 'src/lib/errors.ts'), 'utf8')
), 'formatApiError helper');

const tenantsPage = fs.readFileSync(
  path.join(root, 'src/features/tenants/tenants-page.tsx'),
  'utf8'
);
assert.ok(!/btn-load-tenants/.test(tenantsPage), 'no manual Load tenants button');
assert.ok(/paste full UUID|Advanced/.test(tenantsPage), 'UUID paste is advanced');
assert.ok(/btn-create-tenant|Create tenant|display_name/.test(tenantsPage), 'tenant create');
assert.ok(/set UUID manually|customId|showCustomId/.test(tenantsPage), 'optional manual UUID');
assert.ok(/formatTenantLabel|normalizeTenantList/.test(shell), 'shell uses tenant labels');
assert.ok(/quotas/.test(shell), 'quotas nav');
assert.ok(/\/acl/.test(shell) && /ACL/.test(shell), 'acl nav');
assert.ok(/\/evaluations/.test(shell) && /Evaluations/.test(shell), 'evaluations nav');
assert.ok(/\/v1\/evaluations/.test(
  fs.readFileSync(path.join(root, 'src/features/evaluations/evaluations-page.tsx'), 'utf8')
), 'evaluations page');
assert.ok(/metric\.description/.test(
  fs.readFileSync(path.join(root, 'src/features/evaluations/evaluations-page.tsx'), 'utf8')
), 'evaluations metric descriptions');
{
  const evalPage = fs.readFileSync(path.join(root, 'src/features/evaluations/evaluations-page.tsx'), 'utf8');
  assert.ok(
    evalPage.indexOf('Experiments') >= 0 && evalPage.indexOf('Experiments') < evalPage.indexOf('Start evaluation'),
    'experiments list above start form'
  );
}
assert.ok(!/phoenix.*http|Open in Phoenix/i.test(
  fs.readFileSync(path.join(root, 'src/features/evaluations/evaluations-page.tsx'), 'utf8')
), 'no Phoenix UI deep link');
assert.ok(/QuotasPage|\/v1\/quotas\//.test(
  fs.readFileSync(path.join(root, 'src/features/quotas/quotas-page.tsx'), 'utf8')
), 'quotas page');

const bundles = fs.readFileSync(
  path.join(root, 'src/features/bundles/bundles-page.tsx'),
  'utf8'
);
assert.ok(/type="file"/.test(bundles), 'bundle file picker');
assert.ok(/isCustom|runtime === 'custom'|runtime === \"custom\"/.test(bundles), 'bundles runtime split');
assert.ok(/createCustomSourceSchema|src-function|Function name/.test(bundles), 'custom Function path');
assert.ok(/prefillFromSource|prefill-banner|searchParams.*from|fromId/.test(bundles), 'bundles ?from= prefill');
assert.ok(/copy-overlays|copyOverlaysBetweenSources|Retry copy/.test(bundles), 'bundles overlay copy checkbox+retry');
assert.ok(/register\('function'\)|function: raw\.function/.test(bundles), 'custom posts function field');
assert.ok(/sha256Checksum/.test(bundles), 'client checksum from file');
assert.ok(/putBundle/.test(bundles), 'Garage PUT via putBundle');
assert.ok(/readOnly/.test(bundles), 'bundle_uri/checksum read-only');
assert.ok(
  /needsBundleFile && !file|!isCustom && !file/.test(bundles),
  'zip register blocked until file chosen (factory path)'
);
assert.ok(/size=\"xl\"|size=\{\"xl\"\}|size=\{'xl'\}/.test(overlays), 'overlay drawer wide for Config');
assert.ok(/DRAWER_SIZE_CLASS|size = 'md'|max-w-2xl/.test(
  fs.readFileSync(path.join(root, 'src/components/drawer.tsx'), 'utf8')
), 'drawer supports size variants');
assert.ok(/ConfigFieldsEditor/.test(bundles), 'bundles uses the unified config fields editor');
assert.ok(!/configText/.test(bundles), 'bundles no raw configText');
assert.ok(/btn-activate-now|Activate now/.test(bundles), 'bundles Activate now CTA');
assert.ok(/Go to Sources/.test(bundles), 'bundles Go to Sources CTA');
assert.ok(/Create pending/.test(bundles), 'custom create CTA label');
assert.ok(/btn-download-scaffold|scaffoldFor/.test(bundles), 'bundles Download scaffold');
assert.ok(/\.zip|agent-nodejs\.zip/.test(bundles), 'scaffold download is zip');
assert.ok(
  fs.existsSync(path.join(root, 'scripts/sync-scaffolds.cjs')),
  'sync-scaffolds copies SoT into public/'
);
assert.ok(
  fs.existsSync(path.join(root, '../../scaffolds/agent-nodejs/package.json')),
  'scaffold zip SoT includes package.json'
);
assert.ok(
  fs.existsSync(path.join(root, '../../scaffolds/agent-python/requirements.txt')),
  'scaffold zip SoT includes requirements.txt'
);

function reqLines(rel) {
  return fs
    .readFileSync(path.join(root, '../..', rel), 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter(Boolean);
}
function reqHas(lines, name) {
  const re = new RegExp(`^${name.replace(/[[\\]]/g, '\\$&')}([=<>!~]|\\[|$)`);
  return lines.some((l) => re.test(l));
}
const agentPyPin = reqLines('services/agent-invoke/python/requirements.txt');
const agentPyScaf = reqLines('scaffolds/agent-python/requirements.txt');
const mcpPyPin = reqLines('services/mcp-invoke/python/requirements.txt');
const mcpPyScaf = reqLines('scaffolds/mcp-python/requirements.txt');
for (const pkg of ['langchain', 'langchain-core', 'nats-py', 'psycopg']) {
  assert.ok(reqHas(agentPyPin, pkg), `agent-invoke python pin has ${pkg}`);
  assert.ok(reqHas(agentPyScaf, pkg), `agent-python scaffold mirror has ${pkg}`);
}
assert.ok(reqHas(mcpPyPin, 'nats-py'), 'mcp-invoke python pin has nats-py');
assert.ok(reqHas(mcpPyScaf, 'nats-py'), 'mcp-python scaffold mirror has nats-py');

const configEntries = fs.readFileSync(
  path.join(root, 'src/lib/config-entries.ts'),
  'utf8'
);
assert.ok(/function configFromEntries/.test(configEntries), 'configFromEntries');
assert.ok(/function entriesFromConfig/.test(configEntries), 'entriesFromConfig');

const display = fs.readFileSync(path.join(root, 'src/lib/display.ts'), 'utf8');
assert.ok(/function shortId/.test(display), 'shortId helper');
assert.ok(/function formatSourceLabel/.test(display), 'formatSourceLabel helper');
assert.ok(/표시 규칙/.test(design), 'DESIGN documents display rules');

const upload = fs.readFileSync(path.join(root, 'src/lib/bundle-upload.ts'), 'utf8');
assert.ok(/function sha256Checksum/.test(upload), 'sha256Checksum helper');
assert.ok(/function putBundle/.test(upload), 'putBundle helper');

assert.ok(/x-aura-tenant-id/i.test(api), 'app must send X-Aura-Tenant-Id');
assert.ok(/\/v1\/tenants/.test(api) || /\/v1\/tenants/.test(
  fs.readFileSync(path.join(root, 'src/features/tenants/tenants-page.tsx'), 'utf8')
), 'app loads tenants');
assert.ok(/\/v1\/sources/.test(
  fs.readFileSync(path.join(root, 'src/features/sources/sources-page.tsx'), 'utf8')
), 'app calls sources');
assert.ok(/\/activate/.test(
  fs.readFileSync(path.join(root, 'src/features/sources/sources-page.tsx'), 'utf8')
), 'app activate');
assert.ok(/\/v1\/audit/.test(
  fs.readFileSync(path.join(root, 'src/features/audit/audit-page.tsx'), 'utf8')
), 'app loads audit');
assert.ok(!/aura\.rpc\.control\.resolve/.test(api), 'UI must not call control.resolve subject');
assert.ok(!/\bnats\.connect\b|\bNATS_URL\b/.test(api), 'UI must not open NATS client');

assert.ok(/runtime_in_config_forbidden/.test(schemas), 'Zod forbids runtime in config');
assert.ok(/react/.test(pkg), 'package.json React');
assert.ok(/tailwindcss/.test(pkg), 'package.json Tailwind');
assert.ok(/zod/.test(pkg), 'package.json Zod');
assert.ok(/@tanstack\/react-query/.test(pkg), 'package.json TanStack Query');
assert.ok(/zustand/.test(pkg), 'package.json Zustand');

assert.ok(/## Commands/.test(design), 'DESIGN Commands');
assert.ok(/admin-ui\.md/.test(design), 'DESIGN links admin-ui.md');
assert.ok(/Non-goals/i.test(design), 'DESIGN Non-goals');

console.log('admin-ui ui.selftest: PASS');
