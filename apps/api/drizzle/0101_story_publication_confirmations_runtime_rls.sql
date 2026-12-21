-- Apply the same runtime-role RLS and least-privilege grants used by other runtime tables.
ALTER TABLE public.story_publication_confirmations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS affiliateos_runtime_access
  ON public.story_publication_confirmations;

CREATE POLICY affiliateos_runtime_access
  ON public.story_publication_confirmations
  FOR ALL TO affiliateos_runtime
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.story_publication_confirmations
  FROM PUBLIC, anon, authenticated, affiliateos_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.story_publication_confirmations
  TO affiliateos_runtime;
