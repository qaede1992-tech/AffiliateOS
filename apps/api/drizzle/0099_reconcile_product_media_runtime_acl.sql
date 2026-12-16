-- Reconcile runtime grants on databases where 0094/0098 were applied
-- before the explicit least-privilege grants were added to those migration files.
REVOKE ALL ON TABLE public.product_media_deletion_audits
  FROM PUBLIC, anon, authenticated, affiliateos_runtime;
GRANT SELECT, INSERT ON TABLE public.product_media_deletion_audits
  TO affiliateos_runtime;
REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER
  ON TABLE public.product_media_deletion_audits FROM affiliateos_runtime;

REVOKE ALL ON TABLE public.product_media_provider_cooldowns
  FROM PUBLIC, anon, authenticated, affiliateos_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.product_media_provider_cooldowns TO affiliateos_runtime;
