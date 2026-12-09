-- Design-only additions to ledger.sqlite; not a runtime migration.
-- Requires the existing analysis_runs table. Time values use UTC ISO text.
PRAGMA foreign_keys = ON;

-- Shared change-log definitions also appear in the external database draft.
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

ALTER TABLE analysis_runs ADD COLUMN discovery_context_json TEXT
  CHECK (discovery_context_json IS NULL
    OR (json_valid(discovery_context_json) AND json_type(discovery_context_json) = 'object'));

CREATE TABLE discovery_progress (
  progress_id TEXT PRIMARY KEY NOT NULL CHECK (length(progress_id) > 0),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('strategy', 'candidate_discovery')),
  owner_id TEXT NOT NULL CHECK (length(owner_id) > 0),
  scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('history', 'memory', 'external')),
  source_id TEXT NOT NULL CHECK (length(source_id) > 0),
  scope_json TEXT NOT NULL CHECK (json_valid(scope_json) AND json_type(scope_json) = 'object'),
  activation_id TEXT NOT NULL CHECK (length(activation_id) > 0),
  activated_at TEXT NOT NULL,
  start_position_json TEXT CHECK (start_position_json IS NULL
    OR (json_valid(start_position_json) AND json_type(start_position_json) = 'object')),
  committed_position_json TEXT CHECK (committed_position_json IS NULL
    OR (json_valid(committed_position_json) AND json_type(committed_position_json) = 'object')),
  active_run_id TEXT REFERENCES analysis_runs(run_id),
  signal_seq INTEGER NOT NULL DEFAULT 0 CHECK (signal_seq >= 0),
  handled_signal_seq INTEGER NOT NULL DEFAULT 0 CHECK (handled_signal_seq >= 0 AND handled_signal_seq <= signal_seq),
  next_check_at TEXT,
  last_error_json TEXT CHECK (last_error_json IS NULL
    OR (json_valid(last_error_json) AND json_type(last_error_json) = 'object')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_kind, owner_id, scope_id),
  CHECK ((start_position_json IS NULL AND committed_position_json IS NULL)
    OR (start_position_json IS NOT NULL AND committed_position_json IS NOT NULL))
) STRICT;
CREATE INDEX discovery_progress_due ON discovery_progress(next_check_at, progress_id)
  WHERE next_check_at IS NOT NULL;
CREATE INDEX discovery_progress_run ON discovery_progress(active_run_id)
  WHERE active_run_id IS NOT NULL;
CREATE INDEX discovery_progress_source ON discovery_progress(source_kind, source_id, progress_id);

CREATE TABLE discovery_progress_parts (
  progress_id TEXT NOT NULL REFERENCES discovery_progress(progress_id),
  activation_id TEXT NOT NULL CHECK (length(activation_id) > 0),
  part_key TEXT NOT NULL CHECK (length(part_key) > 0),
  coverage_json TEXT NOT NULL CHECK (json_valid(coverage_json) AND json_type(coverage_json) = 'object'),
  state TEXT NOT NULL CHECK (state IN ('completed', 'incomplete')),
  wait_json TEXT CHECK (wait_json IS NULL
    OR (json_valid(wait_json) AND json_type(wait_json) = 'object')),
  next_check_at TEXT,
  run_id TEXT NOT NULL REFERENCES analysis_runs(run_id),
  result_ref TEXT NOT NULL CHECK (length(result_ref) > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (progress_id, activation_id, part_key),
  CHECK ((state = 'completed' AND wait_json IS NULL AND next_check_at IS NULL)
    OR (state = 'incomplete' AND wait_json IS NOT NULL))
) STRICT;
CREATE INDEX discovery_parts_due ON discovery_progress_parts(next_check_at, progress_id)
  WHERE state = 'incomplete' AND next_check_at IS NOT NULL;
CREATE INDEX discovery_parts_run ON discovery_progress_parts(run_id);
