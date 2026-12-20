PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  planner_color TEXT NOT NULL DEFAULT '#2563eb',
  planner_short_code TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','moderator','user')),
  system_role TEXT NOT NULL DEFAULT 'user' CHECK(system_role IN ('system_admin','user')),
  mfa_secret_cipher TEXT NOT NULL DEFAULT '',
  mfa_pending_secret_cipher TEXT NOT NULL DEFAULT '',
  mfa_enabled INTEGER NOT NULL DEFAULT 0 CHECK(mfa_enabled IN (0,1)),
  mfa_recovery_codes_json TEXT NOT NULL DEFAULT '[]',
  theme TEXT NOT NULL DEFAULT 'industrial-pro',
  status_focus INTEGER NOT NULL DEFAULT 0 CHECK(status_focus IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('success','failure','blocked','info')),
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_user ON security_events(user_id,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS project_memberships (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('project_admin','moderator','user')),
  active INTEGER NOT NULL DEFAULT 1,
  planner_enabled INTEGER NOT NULL DEFAULT 1,
  assignable INTEGER NOT NULL DEFAULT 1,
  can_manage_external_dependencies INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(project_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS controller_groups (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES controller_groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(project_id,parent_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS controllers (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  group_id INTEGER REFERENCES controller_groups(id) ON DELETE SET NULL,
  code TEXT NOT NULL,
  leaf_code TEXT NOT NULL DEFAULT '',
  area TEXT NOT NULL DEFAULT 'Body Shop',
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,code)
) STRICT;

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(project_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS subcategories (
  id INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  default_function TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(category_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS task_categories (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(project_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS task_subcategories (
  id INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES task_categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(category_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS options (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  external_dependency_enabled INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(project_id,kind,value)
) STRICT;

CREATE TABLE IF NOT EXISTS settings (
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY(project_id,key)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS function_groups (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  controller_id INTEGER NOT NULL REFERENCES controllers(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(controller_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS function_group_elements (
  id INTEGER PRIMARY KEY,
  function_group_id INTEGER NOT NULL REFERENCES function_groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(function_group_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS function_group_subcategories (
  id INTEGER PRIMARY KEY,
  function_group_id INTEGER NOT NULL REFERENCES function_groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(function_group_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS function_group_checks (
  id INTEGER PRIMARY KEY,
  function_group_id INTEGER NOT NULL REFERENCES function_groups(id) ON DELETE CASCADE,
  element_id INTEGER REFERENCES function_group_elements(id) ON DELETE SET NULL,
  group_subcategory_id INTEGER REFERENCES function_group_subcategories(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  criticality TEXT NOT NULL DEFAULT 'Medium',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS function_group_check_subcategories (
  check_id INTEGER NOT NULL REFERENCES function_group_checks(id) ON DELETE CASCADE,
  subcategory_id INTEGER NOT NULL REFERENCES subcategories(id) ON DELETE CASCADE,
  PRIMARY KEY(check_id,subcategory_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS status_boards (
  id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,description TEXT NOT NULL DEFAULT '',sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS status_groups (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  board_id INTEGER REFERENCES status_boards(id),
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  inherit_from_group_id INTEGER REFERENCES status_groups(id) ON DELETE SET NULL,
  inherit_from_subgroup_id INTEGER REFERENCES status_subgroups(id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,board_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS status_subgroups (
  id INTEGER PRIMARY KEY,
  status_group_id INTEGER NOT NULL REFERENCES status_groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  inherit_from_group_id INTEGER REFERENCES status_groups(id) ON DELETE SET NULL,
  inherit_from_subgroup_id INTEGER REFERENCES status_subgroups(id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(status_group_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS status_columns (
  id INTEGER PRIMARY KEY,
  status_group_id INTEGER NOT NULL REFERENCES status_groups(id) ON DELETE CASCADE,
  status_subgroup_id INTEGER REFERENCES status_subgroups(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  column_role TEXT NOT NULL DEFAULT 'subpoint' CHECK(column_role IN ('basic','subpoint')),
  field_type TEXT NOT NULL DEFAULT 'status' CHECK(field_type IN ('status','text')),
  include_in_progress INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS status_workflow_states (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  value TEXT NOT NULL,
  label TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '○',
  description TEXT NOT NULL DEFAULT '',
  system_key TEXT,
  included INTEGER NOT NULL DEFAULT 1,
  counts_as_done INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,value),
  UNIQUE(project_id,system_key)
) STRICT;

CREATE TABLE IF NOT EXISTS status_state_sets (
  id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,is_default INTEGER NOT NULL DEFAULT 0,
  UNIQUE(project_id,name)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_status_default_state_set ON status_state_sets(project_id) WHERE is_default=1;
CREATE TABLE IF NOT EXISTS status_state_set_members (
  set_id INTEGER NOT NULL REFERENCES status_state_sets(id) ON DELETE CASCADE,
  state_id INTEGER NOT NULL REFERENCES status_workflow_states(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(set_id,state_id)
) STRICT;

CREATE TABLE IF NOT EXISTS status_items (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  controller_id INTEGER NOT NULL REFERENCES controllers(id) ON DELETE CASCADE,
  controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE SET NULL,
  test_id TEXT NOT NULL UNIQUE,
  station TEXT NOT NULL,
  function_detail TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'General',
  subcategory TEXT NOT NULL DEFAULT '',
  milestone TEXT NOT NULL DEFAULT '',
  criticality TEXT NOT NULL DEFAULT 'Medium',
  responsible TEXT NOT NULL DEFAULT '',
  responsible_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Never checked',
  dependency_override INTEGER NOT NULL DEFAULT 0,
  checked_by TEXT NOT NULL DEFAULT '',
  checked_on TEXT,
  environment TEXT NOT NULL DEFAULT 'Factory',
  current_note TEXT NOT NULL DEFAULT '',
  evidence_link TEXT NOT NULL DEFAULT '',
  function_group_id INTEGER REFERENCES function_groups(id) ON DELETE SET NULL,
  function_group_element_id INTEGER REFERENCES function_group_elements(id) ON DELETE SET NULL,
  function_group_subcategory_id INTEGER REFERENCES function_group_subcategories(id) ON DELETE SET NULL,
  function_group_check_id INTEGER REFERENCES function_group_checks(id) ON DELETE SET NULL,
  board_id INTEGER REFERENCES status_boards(id),
  status_group_id INTEGER REFERENCES status_groups(id) ON DELETE SET NULL,
  status_subgroup_id INTEGER REFERENCES status_subgroups(id) ON DELETE SET NULL,
  progress_updated_at TEXT,
  progress_updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS status_cell_values (
  status_item_id INTEGER NOT NULL REFERENCES status_items(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES status_columns(id) ON DELETE CASCADE,
  value TEXT NOT NULL DEFAULT '',
  dependency_blocked INTEGER NOT NULL DEFAULT 0 CHECK(dependency_blocked IN (0,1)),
  dependency_previous_value TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(status_item_id,column_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  controller_id INTEGER NOT NULL REFERENCES controllers(id) ON DELETE CASCADE,
  controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  station TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'Medium',
  owner TEXT NOT NULL DEFAULT '',
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'To do',
  start_date TEXT,
  due_date TEXT,
  category TEXT NOT NULL DEFAULT '',
  subcategory TEXT NOT NULL DEFAULT '',
  info_link TEXT NOT NULL DEFAULT '',
  linked_test_id TEXT,
  linked_entity_type TEXT NOT NULL DEFAULT '',
  linked_entity_id INTEGER,
  recurrence_interval INTEGER NOT NULL DEFAULT 0,
  recurrence_unit TEXT NOT NULL DEFAULT 'days' CHECK(recurrence_unit IN ('days','weeks','months')),
  recurrence_next_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  function_group_id INTEGER REFERENCES function_groups(id) ON DELETE SET NULL,
  function_group_element_id INTEGER REFERENCES function_group_elements(id) ON DELETE SET NULL,
  other_object TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS status_default_sets (
  id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status_group_id INTEGER NOT NULL REFERENCES status_groups(id) ON DELETE CASCADE,
  status_subgroup_id INTEGER REFERENCES status_subgroups(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1,rows_json TEXT NOT NULL DEFAULT '[]',columns_json TEXT NOT NULL DEFAULT '[]',
  controller_ids_json TEXT NOT NULL DEFAULT '[]',updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_status_default_scope ON status_default_sets(status_group_id,COALESCE(status_subgroup_id,0));
CREATE TABLE IF NOT EXISTS status_default_instances (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  set_id INTEGER NOT NULL REFERENCES status_default_sets(id) ON DELETE CASCADE,
  row_key TEXT NOT NULL,controller_id INTEGER NOT NULL REFERENCES controllers(id) ON DELETE CASCADE,
  status_item_id INTEGER REFERENCES status_items(id) ON DELETE SET NULL,
  PRIMARY KEY(set_id,row_key,controller_id)
) STRICT;

CREATE TABLE IF NOT EXISTS task_checklist (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  weight REAL NOT NULL DEFAULT 1 CHECK(weight > 0),
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS task_scope_checklist (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  controller_id INTEGER NOT NULL REFERENCES controllers(id) ON DELETE CASCADE,
  done INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(task_id,controller_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS task_assignees (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_directly INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(task_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS task_images (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_token TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK(mime_type IN ('image/webp','image/jpeg','image/png')),
  byte_size INTEGER NOT NULL CHECK(byte_size > 0 AND byte_size <= 900000),
  width INTEGER NOT NULL CHECK(width > 0 AND width <= 10000),
  height INTEGER NOT NULL CHECK(height > 0 AND height <= 10000),
  image_data BLOB NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS status_assignees (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status_id INTEGER NOT NULL REFERENCES status_items(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(status_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS open_points (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  controller_id INTEGER NOT NULL REFERENCES controllers(id) ON DELETE CASCADE,
  controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE SET NULL,
  issue_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  impact TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'Medium',
  owner TEXT NOT NULL DEFAULT '',
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Open',
  waiting_for TEXT NOT NULL DEFAULT '',
  next_action TEXT NOT NULL DEFAULT '',
  start_date TEXT,
  due_date TEXT,
  reminder_date TEXT,
  category TEXT NOT NULL DEFAULT '',
  subcategory TEXT NOT NULL DEFAULT '',
  info_link TEXT NOT NULL DEFAULT '',
  linked_test_id TEXT,
  linked_entity_type TEXT NOT NULL DEFAULT '',
  linked_entity_id INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS daily_notes (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  controller_id INTEGER REFERENCES controllers(id) ON DELETE SET NULL,
  controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE SET NULL,
  note_date TEXT NOT NULL,
  shift TEXT NOT NULL DEFAULT 'Dzień',
  author TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'Postęp',
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  linked_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  linked_status_id INTEGER REFERENCES status_items(id) ON DELETE SET NULL,
  linked_point_id INTEGER REFERENCES open_points(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  controller_id INTEGER REFERENCES controllers(id) ON DELETE SET NULL,
  controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Open',
  priority TEXT NOT NULL DEFAULT 'Medium',
  due_date TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS goal_links (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point')),
  entity_id INTEGER NOT NULL,
  UNIQUE(goal_id,entity_type,entity_id)
) STRICT;

CREATE TABLE IF NOT EXISTS entity_mentions (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','note')),
  entity_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(entity_type,entity_id,user_id)
) STRICT;

CREATE TABLE IF NOT EXISTS entity_links (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK(source_type IN ('status','task','point','note','goal')),
  source_id INTEGER NOT NULL,
  target_type TEXT NOT NULL CHECK(target_type IN ('status','task','point','note','goal')),
  target_id INTEGER NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,source_type,source_id,target_type,target_id)
) STRICT;

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL DEFAULT 1 REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','update','delete','migrate')),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  changes_json TEXT NOT NULL DEFAULT '{}',
  snapshot_json TEXT NOT NULL DEFAULT '{}'
) STRICT;

CREATE TABLE IF NOT EXISTS export_templates (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  detail_level TEXT NOT NULL DEFAULT 'detailed',
  columns_json TEXT NOT NULL DEFAULT '[]',
  filters_json TEXT NOT NULL DEFAULT '{}',
  sort_key TEXT NOT NULL DEFAULT '',
  sort_direction TEXT NOT NULL DEFAULT 'asc',
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS project_sequences (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  next_value INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(project_id,entity_type)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS planner_vehicles (
  id INTEGER PRIMARY KEY,
  -- Creation context only; the global vehicle must survive deletion of this project.
  project_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  registration_number TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,code),
  UNIQUE(project_id,registration_number)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_entries (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  shift TEXT NOT NULL DEFAULT 'Dzień',
  controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE CASCADE,
  work_mode TEXT NOT NULL DEFAULT 'online' CHECK(work_mode IN ('online','offline')),
  transport_mode TEXT NOT NULL DEFAULT 'none' CHECK(transport_mode IN ('none','transport_work','transport_only')),
  duration_hours REAL NOT NULL DEFAULT 0 CHECK(duration_hours >= 0),
  work_period TEXT NOT NULL DEFAULT '',
  allocated_hours REAL CHECK(allocated_hours IS NULL OR allocated_hours >= 0),
  activity_order INTEGER NOT NULL DEFAULT 0 CHECK(activity_order >= 0),
  count_in_manpower INTEGER NOT NULL DEFAULT 1 CHECK(count_in_manpower IN (0,1)),
  vehicle_id INTEGER REFERENCES planner_vehicles(id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  cross_project_request_id INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS planner_raw_plans (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  from_date TEXT NOT NULL,
  to_date TEXT NOT NULL,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,owner_user_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_raw_entries (
  id INTEGER PRIMARY KEY,
  raw_plan_id INTEGER NOT NULL REFERENCES planner_raw_plans(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  shift TEXT NOT NULL DEFAULT 'Dzień',
  controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE CASCADE,
  work_mode TEXT NOT NULL DEFAULT 'online' CHECK(work_mode IN ('online','offline')),
  transport_mode TEXT NOT NULL DEFAULT 'none' CHECK(transport_mode IN ('none','transport_work','transport_only')),
  duration_hours REAL NOT NULL DEFAULT 0 CHECK(duration_hours >= 0),
  work_period TEXT NOT NULL DEFAULT '',
  allocated_hours REAL CHECK(allocated_hours IS NULL OR allocated_hours >= 0),
  activity_order INTEGER NOT NULL DEFAULT 0 CHECK(activity_order >= 0),
  count_in_manpower INTEGER NOT NULL DEFAULT 1 CHECK(count_in_manpower IN (0,1)),
  vehicle_id INTEGER REFERENCES planner_vehicles(id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS planner_raw_users (
  raw_plan_id INTEGER NOT NULL REFERENCES planner_raw_plans(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(raw_plan_id,user_id)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_raw_projects (
  raw_plan_id INTEGER NOT NULL REFERENCES planner_raw_plans(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY(raw_plan_id,project_id)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_raw_absences (
  id INTEGER PRIMARY KEY,
  raw_plan_id INTEGER NOT NULL REFERENCES planner_raw_plans(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  absence_date TEXT NOT NULL,
  absence_type TEXT NOT NULL CHECK(absence_type IN ('time_off','vacation')),
  note TEXT NOT NULL DEFAULT '',
  UNIQUE(raw_plan_id,user_id,absence_date)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_raw_time_adjustments (
  raw_plan_id INTEGER NOT NULL REFERENCES planner_raw_plans(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  actual_hours_adjustment REAL NOT NULL DEFAULT 0,
  overtime_raw_adjustment REAL NOT NULL DEFAULT 0,
  overtime_weighted_adjustment REAL NOT NULL DEFAULT 0,
  work_start_time TEXT,
  work_end_time TEXT,
  overtime_raw_balance_override REAL,
  overtime_weighted_balance_override REAL,
  note TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(raw_plan_id,project_id,user_id,plan_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS planner_cross_project_requests (
  id INTEGER PRIMARY KEY,
  source_project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  work_mode TEXT NOT NULL DEFAULT 'online' CHECK(work_mode IN ('online','offline')),
  shift TEXT NOT NULL DEFAULT 'Dzień',
  count_in_manpower INTEGER NOT NULL DEFAULT 1 CHECK(count_in_manpower IN (0,1)),
  note TEXT NOT NULL DEFAULT '',
  entries_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  linked_entry_id INTEGER REFERENCES planner_entries(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK(source_project_id!=target_project_id),
  UNIQUE(source_project_id,target_project_id,user_id,plan_date)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_project_requirements (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  work_mode TEXT NOT NULL CHECK(work_mode IN ('online','offline')),
  required_count INTEGER NOT NULL DEFAULT 0 CHECK(required_count >= 0),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(project_id,plan_date,work_mode)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS planner_day_comments (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id,plan_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS planner_project_locks (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  locked_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  locked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_activity_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS planner_global_locks (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  locked_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  locked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_activity_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id,plan_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS planner_day_history (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'update',
  before_json TEXT NOT NULL DEFAULT '{}',
  after_json TEXT NOT NULL DEFAULT '{}',
  changes_json TEXT NOT NULL DEFAULT '[]',
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS planner_information_queue (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  history_id INTEGER REFERENCES planner_day_history(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','informed')),
  informed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  informed_at TEXT,
  informed_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS planner_snapshots (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  year INTEGER NOT NULL CHECK(year BETWEEN 2026 AND 2040),
  quarter INTEGER NOT NULL CHECK(quarter BETWEEN 1 AND 4),
  name TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS planner_requirements (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  controller_group_id INTEGER NOT NULL REFERENCES controller_groups(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  work_mode TEXT NOT NULL CHECK(work_mode IN ('online','offline')),
  required_count INTEGER NOT NULL DEFAULT 0 CHECK(required_count >= 0),
  manual_required_count INTEGER NOT NULL DEFAULT 0 CHECK(manual_required_count >= 0),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,controller_group_id,plan_date,work_mode)
) STRICT;

CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  info_link TEXT NOT NULL DEFAULT '',
  importance TEXT NOT NULL DEFAULT 'Normalna',
  entry_type TEXT NOT NULL DEFAULT 'message' CHECK(entry_type IN ('message','decision','scope_change')),
  rationale TEXT NOT NULL DEFAULT '',
  effective_date TEXT,
  decision_status TEXT NOT NULL DEFAULT 'published' CHECK(decision_status IN ('draft','published','implemented','superseded')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS announcement_labels (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL DEFAULT 'blue',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(project_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS announcement_label_links (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  label_id INTEGER NOT NULL REFERENCES announcement_labels(id) ON DELETE CASCADE,
  PRIMARY KEY(announcement_id,label_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS announcement_scopes (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  controller_group_id INTEGER NOT NULL REFERENCES controller_groups(id) ON DELETE CASCADE,
  PRIMARY KEY(announcement_id,controller_group_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS announcement_users (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(announcement_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS announcement_links (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','note','goal')),
  entity_id INTEGER NOT NULL,
  PRIMARY KEY(announcement_id,entity_type,entity_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS announcement_reads (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(announcement_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS entity_comments (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal')),
  entity_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS comment_mentions (
  comment_id INTEGER NOT NULL REFERENCES entity_comments(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(comment_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('assignment','announcement','comment','handover','automation','meeting','mention','watch')),
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal','note','announcement','handover','meeting')),
  entity_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  event_count INTEGER NOT NULL DEFAULT 1,
  planner_changes_json TEXT NOT NULL DEFAULT '',
  snoozed_until TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS entity_notification_preferences (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal')),
  entity_id INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('watching','muted')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(project_id,user_id,entity_type,entity_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS user_communication_preferences (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  digest_enabled INTEGER NOT NULL DEFAULT 0 CHECK(digest_enabled IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(project_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS announcement_snoozes (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snoozed_until TEXT NOT NULL,
  PRIMARY KEY(announcement_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS completion_requirements (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  requires_evidence INTEGER NOT NULL DEFAULT 0,
  requires_second_approval INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(project_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS entity_requirements (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point')),
  entity_id INTEGER NOT NULL,
  requirement_id INTEGER NOT NULL REFERENCES completion_requirements(id) ON DELETE CASCADE,
  status_column_id INTEGER NOT NULL DEFAULT 0 CHECK(status_column_id>=0 AND (status_column_id=0 OR entity_type='status')),
  PRIMARY KEY(entity_type,entity_id,status_column_id,requirement_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS planner_holidays (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  holiday_date TEXT NOT NULL,
  name TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,holiday_date)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_absences (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  absence_date TEXT NOT NULL,
  absence_type TEXT NOT NULL CHECK(absence_type IN ('time_off','vacation')),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,user_id,absence_date)
) STRICT;

CREATE TABLE IF NOT EXISTS system_holidays (
  id INTEGER PRIMARY KEY,
  holiday_date TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS system_absences (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  absence_date TEXT NOT NULL,
  absence_type TEXT NOT NULL CHECK(absence_type IN ('time_off','vacation')),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id,absence_date)
) STRICT;

CREATE TABLE IF NOT EXISTS planner_overlap_reviews (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(project_id,user_id,plan_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS planner_time_adjustments (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_date TEXT NOT NULL,
  actual_hours_adjustment REAL NOT NULL DEFAULT 0,
  overtime_raw_adjustment REAL NOT NULL DEFAULT 0,
  overtime_weighted_adjustment REAL NOT NULL DEFAULT 0,
  work_start_time TEXT,
  work_end_time TEXT,
  overtime_raw_balance_override REAL,
  overtime_weighted_balance_override REAL,
  note TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(project_id,user_id,plan_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS calendar_item_dates (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','note','goal')),
  entity_id INTEGER NOT NULL,
  calendar_date TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,entity_type,entity_id,calendar_date)
) STRICT;

CREATE TABLE IF NOT EXISTS calendar_annotations (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  controller_id INTEGER REFERENCES controllers(id) ON DELETE SET NULL,
  assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  color TEXT NOT NULL DEFAULT 'blue',
  background_color TEXT NOT NULL DEFAULT '#dcfce7',
  text_color TEXT NOT NULL DEFAULT '#14532d',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS calendar_annotation_scopes (
  annotation_id INTEGER NOT NULL REFERENCES calendar_annotations(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK(scope_type IN ('project','group','controller')),
  scope_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(annotation_id,scope_type,scope_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS saved_views (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  module TEXT NOT NULL CHECK(module IN ('status','tasks','points','operations')),
  name TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'personal' CHECK(visibility IN ('personal','team')),
  config_json TEXT NOT NULL DEFAULT '{}',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,owner_user_id,module,name)
) STRICT;

CREATE TABLE IF NOT EXISTS task_dependencies (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  prerequisite_task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  lag_days INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(task_id,prerequisite_task_id),
  CHECK(task_id!=prerequisite_task_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS entity_dependencies (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  dependent_type TEXT NOT NULL CHECK(dependent_type IN ('status','task','point')),
  dependent_id INTEGER NOT NULL,
  prerequisite_type TEXT NOT NULL CHECK(prerequisite_type IN ('status','task','point')),
  prerequisite_id INTEGER NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(dependent_type,dependent_id,prerequisite_type,prerequisite_id),
  CHECK(dependent_type!=prerequisite_type OR dependent_id!=prerequisite_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS shift_handovers (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  handover_date TEXT NOT NULL,
  from_shift TEXT NOT NULL,
  to_shift TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','accepted')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  accepted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  accepted_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS shift_handover_items (
  handover_id INTEGER NOT NULL REFERENCES shift_handovers(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal','note')),
  entity_id INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(handover_id,entity_type,entity_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS automation_rules (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL CHECK(trigger_type IN ('overdue','due_soon','reminder_due','unassigned','blocked','in_progress')),
  entity_types_json TEXT NOT NULL DEFAULT '[]',
  days_offset INTEGER NOT NULL DEFAULT 0,
  action_type TEXT NOT NULL CHECK(action_type IN ('notify_assignees','notify_managers','escalate_priority')),
  actions_json TEXT NOT NULL DEFAULT '[]',
  target_priority TEXT NOT NULL DEFAULT 'High',
  active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  last_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(project_id,name)
) STRICT;

CREATE TABLE IF NOT EXISTS automation_rule_hits (
  rule_id INTEGER NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  hit_key TEXT NOT NULL,
  executed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(rule_id,entity_type,entity_id,hit_key)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_note_sections (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  note_id INTEGER NOT NULL REFERENCES daily_notes(id) ON DELETE CASCADE,
  information_type TEXT NOT NULL DEFAULT 'Aktualizacja',
  content TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS daily_note_section_scopes (
  section_id INTEGER NOT NULL REFERENCES daily_note_sections(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK(scope_type IN ('project','group','controller')),
  scope_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(section_id,scope_type,scope_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_note_section_links (
  section_id INTEGER NOT NULL REFERENCES daily_note_sections(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal','note')),
  entity_id INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(section_id,entity_type,entity_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_note_section_recipients (
  section_id INTEGER NOT NULL REFERENCES daily_note_sections(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(section_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS project_meetings (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  meeting_date TEXT NOT NULL,
  period_from TEXT,
  period_to TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
  summary TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  closed_at TEXT,
  published_at TEXT,
  published_announcement_id INTEGER REFERENCES announcements(id) ON DELETE SET NULL,
  published_snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS project_meeting_items (
  id INTEGER PRIMARY KEY,
  meeting_id INTEGER NOT NULL REFERENCES project_meetings(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal','note')),
  entity_id INTEGER NOT NULL,
  decision TEXT NOT NULL DEFAULT '',
  objective TEXT NOT NULL DEFAULT 'Kontynuacja',
  outcome_comment TEXT NOT NULL DEFAULT '',
  target_status TEXT NOT NULL DEFAULT '',
  meeting_priority TEXT NOT NULL DEFAULT '3',
  baseline_json TEXT NOT NULL DEFAULT '{}',
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status_changed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  group_name TEXT NOT NULL DEFAULT '',
  group_key TEXT NOT NULL DEFAULT '',
  due_date TEXT,
  item_status TEXT NOT NULL DEFAULT 'open' CHECK(item_status IN ('open','decided','deferred')),
  review_confirmed INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(meeting_id,entity_type,entity_id)
) STRICT;

CREATE TABLE IF NOT EXISTS project_meeting_item_assignees (
  meeting_item_id INTEGER NOT NULL REFERENCES project_meeting_items(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(meeting_item_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS project_meeting_item_workers (
  meeting_item_id INTEGER NOT NULL REFERENCES project_meeting_items(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(meeting_item_id,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS external_dependencies (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal')),
  entity_id INTEGER NOT NULL,
  party TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  contact_person TEXT NOT NULL DEFAULT '',
  contact_email TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  dependency_status TEXT NOT NULL DEFAULT 'waiting' CHECK(dependency_status IN ('waiting','responded','resolved')),
  configuration_pending INTEGER NOT NULL DEFAULT 0,
  auto_created INTEGER NOT NULL DEFAULT 0,
  requested_at TEXT NOT NULL,
  expected_date TEXT,
  next_followup TEXT,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS external_dependency_updates (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  dependency_id INTEGER NOT NULL REFERENCES external_dependencies(id) ON DELETE CASCADE,
  update_type TEXT NOT NULL DEFAULT 'communication' CHECK(update_type IN ('reported','communication')),
  previous_status TEXT NOT NULL DEFAULT '',
  dependency_status TEXT NOT NULL CHECK(dependency_status IN ('waiting','responded')),
  response_context TEXT NOT NULL DEFAULT '',
  response_date TEXT,
  our_response_date TEXT,
  expected_date TEXT,
  next_followup TEXT,
  contact_person TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS entity_edit_locks (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','goal')),
  entity_id INTEGER NOT NULL,
  locked_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  locked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(project_id,entity_type,entity_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_status_controller_status ON status_items(controller_id,status);
CREATE INDEX IF NOT EXISTS idx_controller_groups_project ON controller_groups(project_id,parent_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_function_groups_controller ON function_groups(controller_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_function_group_subcategories ON function_group_subcategories(function_group_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_function_checks_group ON function_group_checks(function_group_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_status_groups_project ON status_groups(project_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_status_subgroups_group ON status_subgroups(status_group_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_status_columns_scope ON status_columns(status_group_id,status_subgroup_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_status_workflow_project ON status_workflow_states(project_id,included,sort_order);
CREATE INDEX IF NOT EXISTS idx_tasks_controller_status ON tasks(controller_id,status);
CREATE INDEX IF NOT EXISTS idx_points_controller_status ON open_points(controller_id,status);
CREATE INDEX IF NOT EXISTS idx_external_dependency_updates ON external_dependency_updates(dependency_id,created_at,id);
CREATE INDEX IF NOT EXISTS idx_notes_controller_date ON daily_notes(controller_id,note_date DESC);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type,entity_id,changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id,changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_mentions_user ON entity_mentions(user_id,entity_type);
CREATE INDEX IF NOT EXISTS idx_entity_links_source ON entity_links(project_id,source_type,source_id);
CREATE INDEX IF NOT EXISTS idx_entity_links_target ON entity_links(project_id,target_type,target_id);
CREATE INDEX IF NOT EXISTS idx_task_assignees_user ON task_assignees(project_id,user_id,task_id);
CREATE INDEX IF NOT EXISTS idx_task_images_task ON task_images(project_id,task_id,created_at,id);
CREATE INDEX IF NOT EXISTS idx_status_assignees_user ON status_assignees(project_id,user_id,status_id);
CREATE INDEX IF NOT EXISTS idx_project_memberships_user ON project_memberships(user_id,active,project_id);
CREATE INDEX IF NOT EXISTS idx_planner_vehicles_project ON planner_vehicles(project_id,sort_order,code);
CREATE INDEX IF NOT EXISTS idx_planner_project_date ON planner_entries(project_id,plan_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_user_date_project ON planner_entries(user_id,plan_date,project_id);
CREATE INDEX IF NOT EXISTS idx_planner_raw_owner ON planner_raw_plans(project_id,owner_user_id,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_planner_raw_entries_date ON planner_raw_entries(raw_plan_id,plan_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_raw_absences_date ON planner_raw_absences(raw_plan_id,absence_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_raw_time_adjustments_date ON planner_raw_time_adjustments(raw_plan_id,plan_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_cross_project_target ON planner_cross_project_requests(target_project_id,status,plan_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_cross_project_source ON planner_cross_project_requests(source_project_id,status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_planner_history_day ON planner_day_history(project_id,user_id,plan_date,created_at);
CREATE INDEX IF NOT EXISTS idx_planner_information_pending ON planner_information_queue(project_id,status,plan_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_snapshots_quarter ON planner_snapshots(project_id,year,quarter,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_planner_requirements_date ON planner_requirements(project_id,plan_date,controller_group_id);
CREATE INDEX IF NOT EXISTS idx_announcements_project ON announcements(project_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_announcement_labels_project ON announcement_labels(project_id,sort_order,name);
CREATE INDEX IF NOT EXISTS idx_calendar_annotations_date ON calendar_annotations(project_id,start_date,end_date);
CREATE INDEX IF NOT EXISTS idx_calendar_annotation_scopes ON calendar_annotation_scopes(scope_type,scope_id,annotation_id);
CREATE INDEX IF NOT EXISTS idx_calendar_item_dates ON calendar_item_dates(project_id,calendar_date,entity_type);
CREATE INDEX IF NOT EXISTS idx_comments_entity ON entity_comments(project_id,entity_type,entity_id,created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(project_id,user_id,read_at,snoozed_until,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_preferences_entity ON entity_notification_preferences(project_id,entity_type,entity_id,mode);
CREATE INDEX IF NOT EXISTS idx_comment_mentions_user ON comment_mentions(user_id,comment_id);
CREATE INDEX IF NOT EXISTS idx_daily_note_section_recipients_user ON daily_note_section_recipients(user_id,section_id);
CREATE INDEX IF NOT EXISTS idx_entity_requirements_entity ON entity_requirements(project_id,entity_type,entity_id);
CREATE INDEX IF NOT EXISTS idx_planner_holidays_date ON planner_holidays(project_id,holiday_date);
CREATE INDEX IF NOT EXISTS idx_planner_absences_date ON planner_absences(project_id,absence_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_time_adjustments_date ON planner_time_adjustments(project_id,plan_date,user_id);
CREATE INDEX IF NOT EXISTS idx_system_absences_date ON system_absences(absence_date,user_id);
CREATE INDEX IF NOT EXISTS idx_planner_overlap_reviews ON planner_overlap_reviews(project_id,status,plan_date,user_id);
CREATE INDEX IF NOT EXISTS idx_saved_views_owner ON saved_views(project_id,module,visibility,owner_user_id);
CREATE INDEX IF NOT EXISTS idx_task_dependencies_task ON task_dependencies(project_id,task_id,prerequisite_task_id);
CREATE INDEX IF NOT EXISTS idx_entity_dependencies_dependent ON entity_dependencies(project_id,dependent_type,dependent_id);
CREATE INDEX IF NOT EXISTS idx_entity_dependencies_prerequisite ON entity_dependencies(project_id,prerequisite_type,prerequisite_id);
CREATE INDEX IF NOT EXISTS idx_handovers_date ON shift_handovers(project_id,handover_date,status);
CREATE INDEX IF NOT EXISTS idx_automation_rules_project ON automation_rules(project_id,active,trigger_type);
CREATE INDEX IF NOT EXISTS idx_note_sections_note ON daily_note_sections(note_id,sort_order);
CREATE INDEX IF NOT EXISTS idx_meetings_project ON project_meetings(project_id,meeting_date DESC);
CREATE INDEX IF NOT EXISTS idx_external_dependencies_entity ON external_dependencies(project_id,entity_type,entity_id,dependency_status);
CREATE INDEX IF NOT EXISTS idx_entity_edit_locks_project ON entity_edit_locks(project_id,entity_type,entity_id);

CREATE TABLE IF NOT EXISTS status_execution_rules (
 project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 scope_type TEXT NOT NULL CHECK(scope_type IN ('group','subgroup','point')),
 scope_id INTEGER NOT NULL,
 rules_json TEXT NOT NULL DEFAULT '{}',updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(project_id,scope_type,scope_id)
) STRICT;
CREATE TRIGGER IF NOT EXISTS cleanup_execution_rules_point AFTER DELETE ON status_items BEGIN DELETE FROM status_execution_rules WHERE scope_type='point' AND scope_id=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS cleanup_execution_rules_group AFTER DELETE ON status_groups BEGIN DELETE FROM status_execution_rules WHERE scope_type='group' AND scope_id=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS cleanup_execution_rules_subgroup AFTER DELETE ON status_subgroups BEGIN DELETE FROM status_execution_rules WHERE scope_type='subgroup' AND scope_id=OLD.id; END;
