import { Navigate, Route, Routes } from 'react-router-dom';
import { Shell } from './shell';
import { TenantsPage } from '@/features/tenants/tenants-page';
import { SourcesPage } from '@/features/sources/sources-page';
import { BundlesPage } from '@/features/bundles/bundles-page';
import { OverlaysPage } from '@/features/overlays/overlays-page';
import { AuditPage } from '@/features/audit/audit-page';
import { QuotasPage } from '@/features/quotas/quotas-page';
import { SecretsPage } from '@/features/secrets/secrets-page';
import { AclPage } from '@/features/acl/acl-page';
import { ToolPoliciesPage } from '@/features/tool-policies/tool-policies-page';
import { EvaluationsPage } from '@/features/evaluations/evaluations-page';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<TenantsPage />} />
        <Route path="sources" element={<SourcesPage />} />
        <Route path="bundles" element={<BundlesPage />} />
        <Route path="overlays" element={<OverlaysPage />} />
        <Route path="secrets" element={<SecretsPage />} />
        <Route path="acl" element={<AclPage />} />
        <Route path="tool-policies" element={<ToolPoliciesPage />} />
        <Route path="evaluations" element={<EvaluationsPage />} />
        <Route path="quotas" element={<QuotasPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
