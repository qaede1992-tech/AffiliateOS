ALTER TABLE public.product_media_candidates
  ADD COLUMN IF NOT EXISTS source_metadata jsonb;

COMMENT ON COLUMN public.product_media_candidates.source_metadata IS
  'Public source provenance for manual review only; Shopee listing and model identifiers do not establish target SKU identity or media usage rights.';
