ALTER TABLE public.product_media_assets
  ADD COLUMN IF NOT EXISTS product_identity_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS product_identity_snapshot_hash varchar(64);

ALTER TABLE public.product_media_identity_audits
  ADD COLUMN IF NOT EXISTS product_identity_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS product_identity_snapshot_hash varchar(64);

ALTER TABLE public.product_media_candidates
  ADD COLUMN IF NOT EXISTS reviewed_product_identity_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS reviewed_product_identity_snapshot_hash varchar(64);

ALTER TABLE public.product_media_candidate_review_audits
  ADD COLUMN IF NOT EXISTS product_identity_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS product_identity_snapshot_hash varchar(64);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.product_media_assets'::regclass
      AND conname = 'product_media_assets_identity_snapshot_pair_check'
  ) THEN
    ALTER TABLE public.product_media_assets
      ADD CONSTRAINT product_media_assets_identity_snapshot_pair_check
      CHECK (
        (product_identity_snapshot IS NULL AND product_identity_snapshot_hash IS NULL)
        OR
        (product_identity_snapshot IS NOT NULL
          AND jsonb_typeof(product_identity_snapshot) = 'object'
          AND product_identity_snapshot_hash IS NOT NULL
          AND length(product_identity_snapshot_hash) = 64
          AND product_identity_snapshot_hash !~ '[^0-9a-f]')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.product_media_identity_audits'::regclass
      AND conname = 'product_media_identity_audits_snapshot_pair_check'
  ) THEN
    ALTER TABLE public.product_media_identity_audits
      ADD CONSTRAINT product_media_identity_audits_snapshot_pair_check
      CHECK (
        (product_identity_snapshot IS NULL AND product_identity_snapshot_hash IS NULL)
        OR
        (product_identity_snapshot IS NOT NULL
          AND jsonb_typeof(product_identity_snapshot) = 'object'
          AND product_identity_snapshot_hash IS NOT NULL
          AND length(product_identity_snapshot_hash) = 64
          AND product_identity_snapshot_hash !~ '[^0-9a-f]')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.product_media_candidates'::regclass
      AND conname = 'product_media_candidates_review_identity_snapshot_pair_check'
  ) THEN
    ALTER TABLE public.product_media_candidates
      ADD CONSTRAINT product_media_candidates_review_identity_snapshot_pair_check
      CHECK (
        (reviewed_product_identity_snapshot IS NULL AND reviewed_product_identity_snapshot_hash IS NULL)
        OR
        (reviewed_product_identity_snapshot IS NOT NULL
          AND jsonb_typeof(reviewed_product_identity_snapshot) = 'object'
          AND reviewed_product_identity_snapshot_hash IS NOT NULL
          AND length(reviewed_product_identity_snapshot_hash) = 64
          AND reviewed_product_identity_snapshot_hash !~ '[^0-9a-f]')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.product_media_candidate_review_audits'::regclass
      AND conname = 'product_media_candidate_review_audits_identity_snapshot_pair_check'
  ) THEN
    ALTER TABLE public.product_media_candidate_review_audits
      ADD CONSTRAINT product_media_candidate_review_audits_identity_snapshot_pair_check
      CHECK (
        (product_identity_snapshot IS NULL AND product_identity_snapshot_hash IS NULL)
        OR
        (product_identity_snapshot IS NOT NULL
          AND jsonb_typeof(product_identity_snapshot) = 'object'
          AND product_identity_snapshot_hash IS NOT NULL
          AND length(product_identity_snapshot_hash) = 64
          AND product_identity_snapshot_hash !~ '[^0-9a-f]')
      );
  END IF;
END;
$$;
