-- Design-only initial schema for external-data.sqlite; not a runtime entrypoint.
-- All *_at_ms and time_* values are UTC Unix milliseconds; NULL means absent.
-- Business record deduplication belongs to importers, not these constraints.
PRAGMA foreign_keys = ON;

CREATE TABLE external_sources (
  source_id TEXT PRIMARY KEY NOT NULL CHECK (length(source_id) > 0),
  source_system TEXT NOT NULL CHECK (length(source_system) > 0),
  name TEXT NOT NULL CHECK (length(name) > 0),
  description TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL CHECK (json_valid(fields_json) AND json_type(fields_json) = 'array'),
  default_select_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(default_select_json) AND json_type(default_select_json) = 'array'),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX external_source_list ON external_sources(source_system, name, source_id);

CREATE TABLE external_blobs (
  content_hash TEXT PRIMARY KEY NOT NULL CHECK (length(content_hash) = 64),
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  content BLOB,
  compressed BLOB,
  created_at_ms INTEGER NOT NULL,
  CHECK ((content IS NOT NULL AND compressed IS NULL)
      OR (content IS NULL AND compressed IS NOT NULL))
) STRICT;

CREATE TABLE external_records (
  record_id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES external_sources(source_id),
  ingested_at_ms INTEGER NOT NULL,
  raw_content_hash TEXT REFERENCES external_blobs(content_hash),
  raw_mime_type TEXT,
  source_locator_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(source_locator_json) AND json_type(source_locator_json) = 'object'),
  text_01 TEXT,
  text_02 TEXT,
  text_03 TEXT,
  text_04 TEXT,
  text_05 TEXT,
  text_06 TEXT,
  text_07 TEXT,
  text_08 TEXT,
  text_09 TEXT,
  text_10 TEXT,
  text_11 TEXT,
  text_12 TEXT,
  text_13 TEXT,
  text_14 TEXT,
  text_15 TEXT,
  text_16 TEXT,
  integer_01 INTEGER,
  integer_02 INTEGER,
  integer_03 INTEGER,
  integer_04 INTEGER,
  number_01 REAL,
  number_02 REAL,
  number_03 REAL,
  number_04 REAL,
  time_01 INTEGER,
  time_02 INTEGER,
  time_03 INTEGER,
  time_04 INTEGER,
  boolean_01 INTEGER CHECK (boolean_01 IN (0, 1)),
  boolean_02 INTEGER CHECK (boolean_02 IN (0, 1)),
  boolean_03 INTEGER CHECK (boolean_03 IN (0, 1)),
  boolean_04 INTEGER CHECK (boolean_04 IN (0, 1)),
  extra_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(extra_json) AND json_type(extra_json) = 'object'),
  UNIQUE (source_id, record_id),
  CHECK ((raw_content_hash IS NULL AND raw_mime_type IS NULL)
      OR (raw_content_hash IS NOT NULL AND raw_mime_type IS NOT NULL))
) STRICT;

CREATE TABLE external_attachment_refs (
  attachment_id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id INTEGER NOT NULL REFERENCES external_records(record_id),
  source_attachment_key TEXT,
  file_name TEXT,
  mime_type TEXT,
  byte_size INTEGER CHECK (byte_size >= 0),
  source_locator_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(source_locator_json) AND json_type(source_locator_json) = 'object'),
  content_state TEXT NOT NULL DEFAULT 'reference_only' CHECK (content_state IN ('reference_only', 'available', 'unavailable')),
  content_hash TEXT REFERENCES external_blobs(content_hash),
  text_state TEXT NOT NULL DEFAULT 'not_extracted' CHECK (text_state IN ('not_extracted', 'available', 'unavailable')),
  text_content_hash TEXT REFERENCES external_blobs(content_hash),
  UNIQUE (record_id, attachment_id),
  CHECK ((content_state = 'available' AND content_hash IS NOT NULL)
      OR (content_state <> 'available' AND content_hash IS NULL)),
  CHECK ((text_state = 'available' AND text_content_hash IS NOT NULL)
      OR (text_state <> 'available' AND text_content_hash IS NULL))
) STRICT;

-- Rebuildable index of non-NULL queryable field values. Text needed only for
-- lexical search uses normalized_text; exact comparison/sorting uses text_value.
-- These are indexes of record/attachment fields, not additional source records.
CREATE TABLE external_field_index (
  index_id INTEGER PRIMARY KEY,
  source_id TEXT NOT NULL,
  record_id INTEGER NOT NULL,
  attachment_id INTEGER,
  field_key TEXT NOT NULL CHECK (length(field_key) > 0),
  value_type TEXT NOT NULL CHECK (value_type IN ('text', 'integer', 'number', 'datetime', 'boolean')),
  text_value TEXT COLLATE BINARY,
  normalized_text TEXT,
  integer_value INTEGER,
  number_value REAL,
  FOREIGN KEY (source_id, record_id) REFERENCES external_records(source_id, record_id),
  FOREIGN KEY (record_id, attachment_id) REFERENCES external_attachment_refs(record_id, attachment_id),
  CHECK (
    (value_type = 'text' AND (text_value IS NOT NULL OR normalized_text IS NOT NULL)
      AND integer_value IS NULL AND number_value IS NULL)
    OR (value_type IN ('integer', 'datetime') AND integer_value IS NOT NULL
      AND text_value IS NULL AND normalized_text IS NULL AND number_value IS NULL)
    OR (value_type = 'boolean' AND integer_value IN (0, 1) AND integer_value IS NOT NULL
      AND text_value IS NULL AND normalized_text IS NULL AND number_value IS NULL)
    OR (value_type = 'number' AND number_value IS NOT NULL
      AND text_value IS NULL AND normalized_text IS NULL AND integer_value IS NULL)
  )
) STRICT;
CREATE UNIQUE INDEX external_field_record
  ON external_field_index(record_id, field_key) WHERE attachment_id IS NULL;
CREATE UNIQUE INDEX external_field_attachment
  ON external_field_index(attachment_id, field_key) WHERE attachment_id IS NOT NULL;
CREATE INDEX external_field_scope
  ON external_field_index(source_id, field_key, record_id, attachment_id);
CREATE INDEX external_field_text
  ON external_field_index(source_id, field_key, text_value, record_id, attachment_id)
  WHERE text_value IS NOT NULL;
CREATE INDEX external_field_integer
  ON external_field_index(source_id, field_key, integer_value, record_id, attachment_id)
  WHERE integer_value IS NOT NULL;
CREATE INDEX external_field_number
  ON external_field_index(source_id, field_key, number_value, record_id, attachment_id)
  WHERE number_value IS NOT NULL;

-- External-content FTS retains postings, not a second copy of normalized_text.
-- Writer maintains FTS and field rows explicitly inside the same transaction.
-- Trigram handles >=3-code-point candidates; short terms use the scoped index.
CREATE VIEW external_search_content AS
  SELECT index_id, normalized_text FROM external_field_index
  WHERE normalized_text IS NOT NULL;

CREATE VIRTUAL TABLE external_field_fts USING fts5(
  normalized_text,
  content = 'external_search_content',
  content_rowid = 'index_id',
  tokenize = 'trigram case_sensitive 1'
);

-- Local change-log metadata uses UTC ISO text and survives record deletion.
CREATE TABLE source_change_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  stream_id TEXT NOT NULL UNIQUE CHECK (length(stream_id) > 0),
  retained_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (retained_through_seq >= 0),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE source_changes (
  change_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('history', 'memory', 'external')),
  source_id TEXT NOT NULL CHECK (length(source_id) > 0),
  record_kind TEXT NOT NULL CHECK (length(record_kind) > 0),
  record_id TEXT NOT NULL CHECK (length(record_id) > 0),
  change_kind TEXT NOT NULL CHECK (change_kind IN ('created', 'updated', 'removed', 'availability_changed')),
  details_json TEXT NOT NULL CHECK (json_valid(details_json) AND json_type(details_json) = 'object'),
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX source_changes_source_order ON source_changes(source_kind, source_id, change_seq);
CREATE INDEX source_changes_record_order ON source_changes(source_kind, source_id, record_kind, record_id, change_seq);
