CREATE TABLE IF NOT EXISTS public.story_publication_confirmations (
  content_id uuid PRIMARY KEY REFERENCES public.content(id) ON DELETE CASCADE,
  confirmed_at timestamptz NOT NULL,
  source varchar(30) NOT NULL DEFAULT 'manual_operator',
  external_story_id varchar(500),
  CONSTRAINT story_publication_confirmations_source_check
    CHECK (source = 'manual_operator')
);
