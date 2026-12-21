ALTER TABLE public.product_media_assets
  ADD COLUMN IF NOT EXISTS deletion_status varchar(24) NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by varchar(255),
  ADD COLUMN IF NOT EXISTS deletion_reason varchar(1000),
  ADD COLUMN IF NOT EXISTS storage_cleanup_completed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.product_media_assets'::regclass
      AND conname = 'product_media_assets_deletion_status_check'
  ) THEN
    ALTER TABLE public.product_media_assets
      ADD CONSTRAINT product_media_assets_deletion_status_check
      CHECK (deletion_status IN ('active', 'pending_cleanup', 'cleanup_failed', 'deleted'));
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.product_media_assets'::regclass
      AND conname = 'product_media_assets_deletion_metadata_check'
  ) THEN
    ALTER TABLE public.product_media_assets
      ADD CONSTRAINT product_media_assets_deletion_metadata_check
      CHECK (
        (deletion_status = 'active' AND deleted_at IS NULL AND deleted_by IS NULL AND deletion_reason IS NULL)
        OR
        (deletion_status <> 'active' AND deleted_at IS NOT NULL AND deleted_by IS NOT NULL AND deletion_reason IS NOT NULL)
      );
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS product_media_assets_deletion_status_created_idx
  ON public.product_media_assets (deletion_status, created_at);

CREATE TABLE IF NOT EXISTS public.product_media_deletion_audits (
  id uuid PRIMARY KEY,
  asset_id uuid NOT NULL REFERENCES public.product_media_assets(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  actor_id varchar(255) NOT NULL,
  actor_role varchar(20) NOT NULL,
  reason varchar(1000) NOT NULL,
  storage_backend varchar(20) NOT NULL,
  bucket varchar(100) NOT NULL,
  object_key varchar(1024) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS product_media_deletion_audits_asset_created_idx
  ON public.product_media_deletion_audits (asset_id, created_at DESC);

REVOKE ALL ON TABLE public.product_media_deletion_audits FROM PUBLIC, anon, authenticated, affiliateos_runtime;
GRANT SELECT, INSERT ON TABLE public.product_media_deletion_audits TO affiliateos_runtime;

ALTER TABLE public.product_media_deletion_audits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS product_media_deletion_audits_runtime_policy
  ON public.product_media_deletion_audits;
CREATE POLICY product_media_deletion_audits_runtime_policy
  ON public.product_media_deletion_audits
  FOR ALL TO affiliateos_runtime
  USING (true)
  WITH CHECK (true);

REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER
  ON public.product_media_deletion_audits FROM affiliateos_runtime;

CREATE OR REPLACE FUNCTION public.prevent_product_media_deletion_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'product media deletion audits are append-only';
END;
$$;

DROP TRIGGER IF EXISTS product_media_deletion_audits_append_only
  ON public.product_media_deletion_audits;
CREATE TRIGGER product_media_deletion_audits_append_only
  BEFORE UPDATE OR DELETE ON public.product_media_deletion_audits
  FOR EACH ROW EXECUTE FUNCTION public.prevent_product_media_deletion_audit_mutation();

REVOKE EXECUTE ON FUNCTION public.prevent_product_media_deletion_audit_mutation() FROM PUBLIC;
