-- Apply the same runtime-role RLS baseline to tables introduced after 0062.
ALTER TABLE public.story_publication_confirmations ENABLE ROW LEVEL SECURITY;

-- The table may already have received this policy from an earlier runtime
-- security baseline in databases where the table predates this migration.
DROP POLICY IF EXISTS affiliateos_runtime_access
  ON public.story_publication_confirmations;

CREATE POLICY affiliateos_runtime_access
  ON public.story_publication_confirmations
  FOR ALL TO affiliateos_runtime
  USING (true)
  WITH CHECK (true);
