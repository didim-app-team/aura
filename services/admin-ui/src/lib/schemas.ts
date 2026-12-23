import { z } from 'zod';

export const uuidSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'tenant UUID required'
  );

export const sessionSchema = z.object({
  bearer: z.string().min(1, 'Bearer token required'),
  baseUrl: z.string().url('base URL required'),
  tenantId: uuidSchema.optional(),
});

export const sourceKindSchema = z.enum(['agent', 'mcp']);
export const runtimeSchema = z.enum(['nodejs', 'python', 'custom']);

const configObjectSchema = z
  .record(z.unknown())
  .superRefine((val, ctx) => {
    if ('runtime' in val || 'function' in val) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'runtime_in_config_forbidden',
      });
    }
  });

export const checksumSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/i, 'checksum must be sha256:<64 hex>');

export const createSourceSchema = z.object({
  kind: sourceKindSchema,
  name: z.string().min(1),
  version: z.string().min(1),
  entrypoint: z.string().min(1),
  bundle_uri: z.string().min(1),
  checksum: checksumSchema,
  runtime: z.enum(['nodejs', 'python']).default('nodejs'),
  sig_uri: z.string().optional(),
  config: configObjectSchema.default({}),
  inputs: z.array(z.unknown()).optional(),
  egress_hosts: z.array(z.string()).optional(),
  secret_refs: z.record(z.string()).optional(),
});

/** Platform LangChain createAgent — no Garage zip; server fills markers. */
export const createPlatformCreateAgentSchema = z.object({
  kind: z.literal('agent'),
  name: z.string().min(1),
  version: z.string().min(1),
  entrypoint: z.literal('aura:createAgent'),
  runtime: z.enum(['nodejs', 'python']).default('nodejs'),
  sig_uri: z.string().optional(),
  config: configObjectSchema.default({}),
  inputs: z.array(z.unknown()).optional(),
  egress_hosts: z.array(z.string()).optional(),
});

/** Platform external A2A agent — no Garage zip; server fills markers. */
export const createPlatformA2aSchema = z.object({
  kind: z.literal('agent'),
  name: z.string().min(1),
  version: z.string().min(1),
  entrypoint: z.literal('aura:a2a'),
  runtime: z.enum(['nodejs', 'python']).default('nodejs'),
  sig_uri: z.string().optional(),
  inputs: z.array(z.unknown()).optional(),
  egress_hosts: z.array(z.string()).optional(),
  secret_refs: z.record(z.string()).optional(),
  config: configObjectSchema.default({}).superRefine((val, ctx) => {
    if (typeof val.a2a_endpoint !== 'string' || !val.a2a_endpoint.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a2a_endpoint_required',
        path: ['a2a_endpoint'],
      });
    }
    for (const k of ['token', 'authorization', 'api_key', 'apiKey', 'bearer', 'password']) {
      if (k in val) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'a2a_secrets_plaintext_forbidden',
          path: [k],
        });
      }
    }
  }),
});

/** Platform external MCP Streamable HTTP — no Garage zip; server fills markers. */
export const createPlatformStreamableHttpSchema = z.object({
  kind: z.literal('mcp'),
  name: z.string().min(1),
  version: z.string().min(1),
  entrypoint: z.literal('aura:streamableHttp'),
  runtime: z.enum(['nodejs', 'python']).default('nodejs'),
  sig_uri: z.string().optional(),
  inputs: z.array(z.unknown()).optional(),
  egress_hosts: z.array(z.string()).optional(),
  secret_refs: z.record(z.string()).optional(),
  config: configObjectSchema.default({}).superRefine((val, ctx) => {
    if (typeof val.mcp_endpoint !== 'string' || !val.mcp_endpoint.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'mcp_endpoint_required',
        path: ['mcp_endpoint'],
      });
    }
  }),
});

/** custom = container executor; `function` = Router name; no entrypoint/Garage. */
export const createCustomSourceSchema = z
  .object({
    kind: sourceKindSchema,
    name: z.string().min(1),
    version: z.string().min(1),
    function: z.string().min(1),
    runtime: z.literal('custom'),
    sig_uri: z.string().optional(),
    config: configObjectSchema.default({}),
    inputs: z.array(z.unknown()).optional(),
    egress_hosts: z.array(z.string()).optional(),
  })
  .superRefine((val, ctx) => {
    const fn = val.function;
    let ok = false;
    if (val.kind === 'agent') {
      ok = fn.startsWith('aura-agent-invoke-') && fn.length > 'aura-agent-invoke-'.length;
    } else if (fn.startsWith('aura-mcp-invoke-rpc-')) {
      ok = fn.length > 'aura-mcp-invoke-rpc-'.length;
    } else if (fn.startsWith('aura-mcp-invoke-')) {
      ok = fn.length > 'aura-mcp-invoke-'.length;
    }
    if (!ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'function_prefix_invalid',
        path: ['function'],
      });
    }
  });

export const overlaySchema = z
  .object({
    principal_id: z.string().min(1),
    config: configObjectSchema.default({}),
    visibility: z.enum(['private', 'group', 'tenant']).optional(),
    group_id: z.string().optional(),
    reason: z.string().optional(),
  })
  .passthrough()
  .superRefine((val, ctx) => {
    if ('secrets' in val || 'secret_value' in val) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'plaintext_secrets_forbidden',
      });
    }
  });

export const reasonSchema = z.object({
  reason: z.string().min(1, 'reason_required'),
});

export const auditItemSchema = z.object({
  id: z.string(),
  actor: z.string(),
  action: z.string(),
  resource_type: z.string(),
  resource_id: z.string(),
  reason: z.string().nullable().optional(),
  detail: z.record(z.unknown()).nullable().optional(),
  at: z.string(),
});

export const auditListSchema = z.object({
  items: z.array(auditItemSchema),
  next_cursor: z.string().nullable().optional(),
});

export type CreateSourceInput = z.infer<typeof createSourceSchema>;
export type CreatePlatformCreateAgentInput = z.infer<
  typeof createPlatformCreateAgentSchema
>;
export type CreatePlatformStreamableHttpInput = z.infer<
  typeof createPlatformStreamableHttpSchema
>;
export type CreatePlatformA2aInput = z.infer<typeof createPlatformA2aSchema>;
export type CreateCustomSourceInput = z.infer<typeof createCustomSourceSchema>;
export type OverlayInput = z.infer<typeof overlaySchema>;
