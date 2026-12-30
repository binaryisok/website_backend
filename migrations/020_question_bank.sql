-- CON-1 question bank schema: questions and papers with immutable revisions
-- in the eight review states, assets, import bookkeeping, review events and
-- the published-only question_search with an HNSW cosine index.
-- Design: docs/design/question-bank.md. Nothing reads or writes these tables
-- yet; the import job and routes come with the CON-1 implementation.
--
-- The vector extension needs a pgvector server image. Moving an existing
-- data directory from postgres:18-alpine (musl) to that image (glibc) changes
-- how text sorts, which corrupts text indexes silently. Such a database has
-- no recorded collation version while the server reports one, so refuse it
-- here. docs/RUNBOOK.md "Moving the database to pgvector" restores a dump
-- into a fresh volume instead.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_database
  WHERE datname = current_database() AND datlocprovider = 'c'
   AND datcollversion IS NULL
   AND pg_database_collation_actual_version(oid) IS NOT NULL) THEN
  RAISE EXCEPTION USING ERRCODE = '55000',
   MESSAGE = 'database has no recorded collation version: it was created under another C library',
   HINT = 'Restore a dump into a fresh pgvector volume, see docs/RUNBOOK.md "Moving the database to pgvector"';
 END IF;
END $$;

-- The extension lives in public, so the type and operator class are
-- qualified: tables may be created under any search_path.
CREATE EXTENSION IF NOT EXISTS vector SCHEMA public;

CREATE TABLE content_sources (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 200),
 kind text NOT NULL CHECK (kind IN ('official_paper','licensed','original')),
 rights_basis text CHECK (length(rights_basis) BETWEEN 1 AND 2000),
 licence_url text CHECK (licence_url ~ '^https://'),
 rights_recorded_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
 rights_recorded_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((rights_basis IS NULL) = (rights_recorded_at IS NULL))
);

CREATE TABLE taxonomy_chapters (
 subject text NOT NULL CHECK (subject IN ('physics','chemistry','mathematics')),
 chapter text NOT NULL CHECK (chapter ~ '^[a-z0-9]+(_[a-z0-9]+)*$'),
 title text NOT NULL,
 chapter_group text,
 aliases text[] NOT NULL DEFAULT '{}',
 taxonomy_version integer NOT NULL CHECK (taxonomy_version >= 1),
 PRIMARY KEY (subject, chapter)
);

CREATE TABLE content_imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 job_id uuid UNIQUE REFERENCES jobs(id) ON DELETE SET NULL,
 source_id uuid NOT NULL REFERENCES content_sources(id),
 created_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
 bundle_sha256 bytea NOT NULL CHECK (length(bundle_sha256) = 32),
 bundle_bytes integer NOT NULL CHECK (bundle_bytes BETWEEN 1 AND 26214400),
 format text NOT NULL CHECK (format IN ('jee-content.v1')),
 phase text NOT NULL DEFAULT 'queued'
  CHECK (phase IN ('queued','staged','embedded','failed')),
 embed_attempts smallint NOT NULL DEFAULT 0,
 counts jsonb NOT NULL DEFAULT '{}',
 report jsonb NOT NULL DEFAULT '{"errors":[],"warnings":[]}',
 created_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz
);

CREATE TABLE content_import_bundles (
 import_id uuid PRIMARY KEY REFERENCES content_imports(id) ON DELETE CASCADE,
 body bytea NOT NULL
);

CREATE TABLE questions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 slug text NOT NULL UNIQUE
  CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 80),
 subject text NOT NULL CHECK (subject IN ('physics','chemistry','mathematics')),
 published_revision_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (id, subject)
);

CREATE TABLE question_revisions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 question_id uuid NOT NULL,
 subject text NOT NULL,
 revision_no integer NOT NULL CHECK (revision_no >= 1),
 state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','in_review',
  'changes_requested','approved','published','superseded','withdrawn','rejected')),
 source_id uuid NOT NULL REFERENCES content_sources(id),
 import_id uuid REFERENCES content_imports(id) ON DELETE SET NULL,
 external_id text CHECK (length(external_id) BETWEEN 1 AND 200),
 provenance text NOT NULL CHECK (provenance IN ('imported','authored','ai_drafted')),
 stem_html text NOT NULL CHECK (length(stem_html) BETWEEN 1 AND 8000),
 options jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(options) = 'array'),
 answer_type text NOT NULL CHECK (answer_type IN ('single_correct',
  'multiple_correct','integer','numerical','matching')),
 answer jsonb NOT NULL CHECK (jsonb_typeof(answer) = 'object'),
 solution_html text CHECK (length(solution_html) <= 20000),
 one_line_solution text CHECK (length(one_line_solution) <= 500),
 concept text CHECK (length(concept) <= 200),
 chapter text NOT NULL,
 topic text CHECK (length(topic) <= 120),
 subtopic text CHECK (length(subtopic) <= 120),
 difficulty smallint CHECK (difficulty BETWEEN 1 AND 5),
 marks_hint numeric(4,1) NOT NULL DEFAULT 4 CHECK (marks_hint > 0),
 key_status text CHECK (key_status IN ('provisional','final')),
 dropped boolean NOT NULL DEFAULT false,
 content_hash bytea NOT NULL CHECK (length(content_hash) = 32),
 html_bytes integer NOT NULL CHECK (html_bytes > 0),
 math_spans smallint NOT NULL CHECK (math_spans BETWEEN 0 AND 128),
 has_assets boolean NOT NULL DEFAULT false,
 embedding public.vector(384),
 embedding_model text,
 embedded_fields text[],
 embedding_truncated boolean,
 validation jsonb NOT NULL DEFAULT '[]',
 created_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 submitted_at timestamptz,
 reviewed_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
 reviewed_at timestamptz,
 published_at timestamptz,
 UNIQUE (question_id, revision_no),
 UNIQUE (id, question_id),
 FOREIGN KEY (question_id, subject) REFERENCES questions(id, subject),
 FOREIGN KEY (subject, chapter) REFERENCES taxonomy_chapters(subject, chapter),
 CHECK ((embedding IS NULL) = (embedding_model IS NULL)),
 CHECK (state <> 'published' OR (published_at IS NOT NULL AND embedding IS NOT NULL))
);

ALTER TABLE questions ADD FOREIGN KEY (published_revision_id, id)
 REFERENCES question_revisions(id, question_id);
CREATE UNIQUE INDEX question_revisions_one_published
 ON question_revisions(question_id) WHERE state = 'published';
CREATE UNIQUE INDEX question_revisions_one_open ON question_revisions(question_id)
 WHERE state IN ('draft','in_review','changes_requested','approved');
CREATE INDEX question_revisions_queue
 ON question_revisions(state, subject, created_at, id);
CREATE INDEX question_revisions_unembedded
 ON question_revisions(question_id) WHERE embedding IS NULL;

CREATE TABLE question_hashes (
 content_hash bytea PRIMARY KEY CHECK (length(content_hash) = 32),
 question_id uuid NOT NULL REFERENCES questions(id)
);

CREATE TABLE question_editors (
 revision_id uuid NOT NULL REFERENCES question_revisions(id),
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 PRIMARY KEY (revision_id, account_id)
);

CREATE TABLE question_assets (
 sha256 bytea PRIMARY KEY CHECK (length(sha256) = 32),
 mime text NOT NULL CHECK (mime IN ('image/png','image/jpeg')),
 body bytea NOT NULL CHECK (length(body) BETWEEN 1 AND 2097152),
 width integer NOT NULL CHECK (width BETWEEN 1 AND 4000),
 height integer NOT NULL CHECK (height BETWEEN 1 AND 4000),
 created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE question_revision_assets (
 revision_id uuid NOT NULL REFERENCES question_revisions(id),
 sha256 bytea NOT NULL REFERENCES question_assets(sha256),
 alt_text text NOT NULL CHECK (length(alt_text) BETWEEN 1 AND 500),
 PRIMARY KEY (revision_id, sha256)
);

CREATE TABLE papers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 exam text NOT NULL CHECK (exam IN ('jee_main','jee_advanced')),
 year smallint NOT NULL CHECK (year BETWEEN 2013 AND 2100),
 session smallint CHECK (session IN (1,2)),
 sat_on date NOT NULL,
 shift smallint CHECK (shift IN (1,2)),
 paper_no smallint NOT NULL CHECK (paper_no IN (1,2)),
 language text NOT NULL DEFAULT 'en' CHECK (language IN ('en')),
 published_revision_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (extract(year FROM sat_on) = year),
 CHECK (exam = 'jee_main' OR (session IS NULL AND shift IS NULL)),
 UNIQUE NULLS NOT DISTINCT (exam, sat_on, shift, paper_no, language)
);

CREATE TABLE paper_revisions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 paper_id uuid NOT NULL REFERENCES papers(id),
 revision_no integer NOT NULL CHECK (revision_no >= 1),
 state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','in_review',
  'changes_requested','approved','published','superseded','withdrawn','rejected')),
 source_id uuid NOT NULL REFERENCES content_sources(id),
 import_id uuid REFERENCES content_imports(id) ON DELETE SET NULL,
 duration_minutes smallint NOT NULL CHECK (duration_minutes BETWEEN 1 AND 600),
 sections jsonb NOT NULL CHECK (jsonb_typeof(sections) = 'array'),
 validation jsonb NOT NULL DEFAULT '[]',
 created_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 submitted_at timestamptz,
 reviewed_by uuid REFERENCES accounts(id) ON DELETE SET NULL,
 reviewed_at timestamptz,
 published_at timestamptz,
 UNIQUE (paper_id, revision_no),
 UNIQUE (id, paper_id),
 CHECK (state <> 'published' OR published_at IS NOT NULL)
);

ALTER TABLE papers ADD FOREIGN KEY (published_revision_id, id)
 REFERENCES paper_revisions(id, paper_id);
CREATE UNIQUE INDEX paper_revisions_one_published
 ON paper_revisions(paper_id) WHERE state = 'published';
CREATE UNIQUE INDEX paper_revisions_one_open ON paper_revisions(paper_id)
 WHERE state IN ('draft','in_review','changes_requested','approved');

CREATE TABLE paper_items (
 paper_revision_id uuid NOT NULL REFERENCES paper_revisions(id),
 position smallint NOT NULL CHECK (position >= 1),
 section text NOT NULL,
 question_id uuid NOT NULL REFERENCES questions(id),
 external_ref text CHECK (length(external_ref) BETWEEN 1 AND 64),
 PRIMARY KEY (paper_revision_id, position),
 UNIQUE (paper_revision_id, question_id),
 UNIQUE (paper_revision_id, external_ref)
);
CREATE INDEX paper_items_question ON paper_items(question_id);

CREATE TABLE review_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 entity text NOT NULL CHECK (entity IN ('question','paper')),
 revision_id uuid NOT NULL,
 action text NOT NULL CHECK (action IN ('create','edit','submit','approve',
  'request_changes','reject','publish','supersede','withdraw')),
 from_state text CHECK (from_state IN ('draft','in_review','changes_requested',
  'approved','published','superseded','withdrawn','rejected')),
 to_state text NOT NULL CHECK (to_state IN ('draft','in_review','changes_requested',
  'approved','published','superseded','withdrawn','rejected')),
 actor_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
 import_id uuid REFERENCES content_imports(id) ON DELETE SET NULL,
 note text CHECK (length(note) <= 2000),
 request_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((action = 'create') = (from_state IS NULL))
);
CREATE INDEX review_events_revision ON review_events(revision_id, created_at);

CREATE TABLE question_search (
 question_id uuid PRIMARY KEY REFERENCES questions(id),
 revision_id uuid NOT NULL UNIQUE REFERENCES question_revisions(id),
 subject text NOT NULL,
 chapter text NOT NULL,
 topic text,
 difficulty smallint,
 answer_type text NOT NULL,
 exam text,
 year smallint,
 has_assets boolean NOT NULL,
 html_bytes integer NOT NULL,
 math_spans smallint NOT NULL,
 embedding public.vector(384) NOT NULL,
 embedding_model text NOT NULL
);
CREATE INDEX question_search_filter ON question_search(subject, chapter, difficulty);
CREATE INDEX question_search_embedding
 ON question_search USING hnsw (embedding public.vector_cosine_ops);
