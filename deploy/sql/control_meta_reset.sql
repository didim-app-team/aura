-- Lab/dev wipe of control meta tables. Destructive — not part of apply-product.
-- Use: bash deploy/scripts/init-control-meta.sh
-- After DROP, apply non-destructive DDL in control_meta.sql.

BEGIN;

DROP TABLE IF EXISTS control_input_bindings CASCADE;
DROP TABLE IF EXISTS control_bundle_scans CASCADE;
DROP TABLE IF EXISTS user_meta_items CASCADE;
DROP TABLE IF EXISTS control_user_secrets CASCADE;
DROP TABLE IF EXISTS control_audit CASCADE;
DROP TABLE IF EXISTS user_meta CASCADE;
DROP TABLE IF EXISTS source_meta CASCADE;
DROP TABLE IF EXISTS tenant_meta CASCADE;

COMMIT;
