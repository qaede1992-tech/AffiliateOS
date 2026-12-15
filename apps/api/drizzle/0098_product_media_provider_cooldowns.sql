CREATE TABLE IF NOT EXISTS public.product_media_provider_cooldowns (
  provider_key varchar(80) PRIMARY KEY,
  paused_until timestamptz NOT NULL,
  reason varchar(120) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS product_media_provider_cooldowns_paused_until_idx
  ON public.product_media_provider_cooldowns (paused_until);

COMMENT ON TABLE public.product_media_provider_cooldowns IS
  'Persistent provider-wide circuit breakers for external media discovery; prevents retries across products, processes, and application restarts.';

REVOKE ALL ON TABLE public.product_media_provider_cooldowns FROM PUBLIC, anon, authenticated, affiliateos_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.product_media_provider_cooldowns TO affiliateos_runtime;
ALTER TABLE public.product_media_provider_cooldowns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS affiliateos_runtime_access ON public.product_media_provider_cooldowns;
CREATE POLICY affiliateos_runtime_access
  ON public.product_media_provider_cooldowns
  FOR ALL TO affiliateos_runtime
  USING (true) WITH CHECK (true);
