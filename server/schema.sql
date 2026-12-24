CREATE TABLE IF NOT EXISTS departments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  parent_id INT UNSIGNED NULL DEFAULT NULL,
  description VARCHAR(255) NOT NULL DEFAULT '',
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_departments_parent (parent_id),
  CONSTRAINT fk_departments_parent FOREIGN KEY (parent_id) REFERENCES departments(id) ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  display_name VARCHAR(100) NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'user',
  admin_level TINYINT UNSIGNED NOT NULL DEFAULT 3,
  is_super_admin TINYINT(1) NOT NULL DEFAULT 0,
  department_id INT UNSIGNED NULL DEFAULT NULL,
  dept_role VARCHAR(20) NOT NULL DEFAULT 'member',
  job_title VARCHAR(80) NOT NULL DEFAULT '',
  password_hash VARCHAR(255) NOT NULL,
  must_change_password TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  last_login_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_users_role (role),
  INDEX idx_users_admin_level (admin_level),
  INDEX idx_users_department_id (department_id),
  INDEX idx_users_active (is_active),
  CONSTRAINT fk_users_department_id FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at DATETIME NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sessions_user_id (user_id),
  INDEX idx_sessions_expires_at (expires_at),
  CONSTRAINT fk_sessions_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS projects (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  code VARCHAR(32) NOT NULL DEFAULT '',
  description VARCHAR(500) NOT NULL DEFAULT '',
  color VARCHAR(20) NOT NULL DEFAULT '#2563EB',
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  owner_user_id INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_projects_status (status),
  INDEX idx_projects_owner (owner_user_id),
  CONSTRAINT fk_projects_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_members (
  project_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  member_role VARCHAR(20) NOT NULL DEFAULT 'member',
  joined_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, user_id),
  INDEX idx_project_members_user (user_id),
  CONSTRAINT fk_project_members_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  CONSTRAINT fk_project_members_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_states (
  user_id INT UNSIGNED NOT NULL PRIMARY KEY,
  data_json LONGTEXT NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
  tasks_migrated TINYINT(1) NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_user_states_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tasks (
  workspace_user_id INT UNSIGNED NOT NULL,
  id VARCHAR(64) NOT NULL,
  name VARCHAR(500) NOT NULL DEFAULT '',
  category VARCHAR(100) NOT NULL DEFAULT '日常任务',
  status VARCHAR(32) NOT NULL DEFAULT '进行中',
  priority VARCHAR(16) NOT NULL DEFAULT '高',
  responsible VARCHAR(120) NOT NULL DEFAULT '',
  participants VARCHAR(500) NOT NULL DEFAULT '',
  project_id INT UNSIGNED NULL DEFAULT NULL,
  description TEXT NULL,
  checklist_json MEDIUMTEXT NULL,
  links_json MEDIUMTEXT NULL,
  blocked TINYINT(1) NOT NULL DEFAULT 0,
  blocker_reason VARCHAR(500) NOT NULL DEFAULT '',
  deadline_mode VARCHAR(16) NOT NULL DEFAULT 'none',
  deadline_date CHAR(10) NULL DEFAULT NULL,
  deadline_text VARCHAR(120) NOT NULL DEFAULT '',
  is_archived TINYINT(1) NOT NULL DEFAULT 0,
  archived_at VARCHAR(40) NULL DEFAULT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  updated_by_user_id INT UNSIGNED NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_user_id, id),
  INDEX idx_tasks_project (project_id, is_archived, status),
  INDEX idx_tasks_workspace_archived (workspace_user_id, is_archived, sort_order),
  INDEX idx_tasks_deadline (is_archived, status, deadline_date),
  INDEX idx_tasks_blocked (is_archived, blocked),
  INDEX idx_tasks_category (category, is_archived),
  CONSTRAINT fk_tasks_workspace_user FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_tasks_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
  CONSTRAINT fk_tasks_updated_by FOREIGN KEY (updated_by_user_id) REFERENCES users(id) ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_daily_actions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_user_id INT UNSIGNED NOT NULL,
  task_id VARCHAR(64) NOT NULL,
  day_key CHAR(10) NOT NULL,
  sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  title VARCHAR(500) NOT NULL DEFAULT '',
  content TEXT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  done TINYINT(1) NOT NULL DEFAULT 0,
  handled_at VARCHAR(40) NULL DEFAULT NULL,
  handled_reason VARCHAR(64) NULL DEFAULT NULL,
  deferred_from CHAR(10) NULL DEFAULT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_tda_workspace_day (workspace_user_id, day_key),
  INDEX idx_tda_task_day (workspace_user_id, task_id, day_key, sort_order),
  INDEX idx_tda_day_status (day_key, status, done),
  CONSTRAINT fk_tda_task FOREIGN KEY (workspace_user_id, task_id) REFERENCES tasks(workspace_user_id, id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_state_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  revision BIGINT UNSIGNED NOT NULL,
  data_json LONGTEXT NOT NULL,
  actor_user_id INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_state_history_user_revision (user_id, revision),
  CONSTRAINT fk_state_history_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  recipient_user_id INT UNSIGNED NOT NULL,
  actor_user_id INT UNSIGNED NOT NULL,
  workspace_user_id INT UNSIGNED NOT NULL,
  source_type VARCHAR(20) NOT NULL,
  source_key VARCHAR(160) NOT NULL,
  source_title VARCHAR(255) NOT NULL,
  source_content TEXT NOT NULL,
  source_meta VARCHAR(255) NOT NULL DEFAULT '',
  completed_at TIMESTAMP NULL DEFAULT NULL,
  completed_by_user_id INT UNSIGNED NULL DEFAULT NULL,
  read_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_notifications_recipient_source (recipient_user_id, source_key),
  INDEX idx_notifications_recipient_created (recipient_user_id, created_at),
  INDEX idx_notifications_recipient_read (recipient_user_id, read_at),
  INDEX idx_notifications_source_key (source_key),
  INDEX idx_notifications_completed_at (completed_at),
  INDEX idx_notifications_workspace_source (workspace_user_id, source_type, source_key),
  CONSTRAINT fk_notifications_recipient FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_notifications_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_notifications_workspace FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_comments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_user_id INT UNSIGNED NOT NULL,
  task_id VARCHAR(64) NOT NULL,
  author_user_id INT UNSIGNED NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_task_comments_target (workspace_user_id, task_id, created_at),
  CONSTRAINT fk_task_comments_workspace FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_comments_author FOREIGN KEY (author_user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_activities (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_user_id INT UNSIGNED NOT NULL,
  task_id VARCHAR(64) NOT NULL,
  actor_user_id INT UNSIGNED NULL DEFAULT NULL,
  action_type VARCHAR(40) NOT NULL,
  summary VARCHAR(500) NOT NULL,
  detail_json TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_task_activities_target (workspace_user_id, task_id, created_at, id),
  CONSTRAINT fk_task_activities_workspace FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_activities_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dingtalk_webhooks (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  scope_type VARCHAR(20) NOT NULL,
  scope_id INT UNSIGNED NOT NULL DEFAULT 0,
  name VARCHAR(100) NOT NULL,
  webhook_url VARCHAR(500) NOT NULL,
  secret_enc TEXT NULL,
  keyword VARCHAR(64) NOT NULL DEFAULT '',
  is_enabled TINYINT(1) NOT NULL DEFAULT 1,
  notify_mentions TINYINT(1) NOT NULL DEFAULT 1,
  notify_blockers TINYINT(1) NOT NULL DEFAULT 1,
  morning_enabled TINYINT(1) NOT NULL DEFAULT 0,
  morning_time CHAR(5) NOT NULL DEFAULT '09:00',
  weekly_enabled TINYINT(1) NOT NULL DEFAULT 0,
  weekly_day TINYINT UNSIGNED NOT NULL DEFAULT 5,
  weekly_time CHAR(5) NOT NULL DEFAULT '16:30',
  last_morning_date CHAR(10) NULL DEFAULT NULL,
  last_weekly_date CHAR(10) NULL DEFAULT NULL,
  created_by_user_id INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_dt_scope (scope_type, scope_id),
  INDEX idx_dt_enabled (is_enabled),
  CONSTRAINT fk_dt_created_by FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS system_settings (
  setting_key VARCHAR(64) NOT NULL PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_by INT UNSIGNED NULL DEFAULT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  feature VARCHAR(40) NOT NULL,
  model VARCHAR(80) NOT NULL DEFAULT '',
  prompt_tokens INT UNSIGNED NOT NULL DEFAULT 0,
  completion_tokens INT UNSIGNED NOT NULL DEFAULT 0,
  duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'ok',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ai_usage_user_time (user_id, created_at),
  INDEX idx_ai_usage_created (created_at),
  CONSTRAINT fk_ai_usage_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS app_state (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  data_json LONGTEXT NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_folders (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  scope_type VARCHAR(20) NOT NULL,
  major_department_id INT UNSIGNED NULL DEFAULT NULL,
  owner_user_id INT UNSIGNED NULL DEFAULT NULL,
  parent_id INT UNSIGNED NULL DEFAULT NULL,
  name VARCHAR(80) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_by INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_kb_folders_scope_dept (scope_type, major_department_id, parent_id, sort_order),
  INDEX idx_kb_folders_owner (scope_type, owner_user_id, parent_id, sort_order),
  CONSTRAINT fk_kb_folder_dept FOREIGN KEY (major_department_id) REFERENCES departments(id) ON DELETE CASCADE,
  CONSTRAINT fk_kb_folder_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_kb_folder_parent FOREIGN KEY (parent_id) REFERENCES kb_folders(id) ON DELETE SET NULL,
  CONSTRAINT fk_kb_folder_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_documents (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  tags VARCHAR(300) NOT NULL DEFAULT '',
  file_name VARCHAR(255) NOT NULL,
  file_ext VARCHAR(24) NOT NULL DEFAULT '',
  mime_type VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
  file_size BIGINT UNSIGNED NOT NULL DEFAULT 0,
  file_sha256 CHAR(64) NOT NULL DEFAULT '',
  storage_key VARCHAR(255) NOT NULL,
  scope_type VARCHAR(20) NOT NULL DEFAULT 'personal',
  major_department_id INT UNSIGNED NULL DEFAULT NULL,
  folder_id INT UNSIGNED NULL DEFAULT NULL,
  owner_user_id INT UNSIGNED NOT NULL,
  updated_by_user_id INT UNSIGNED NULL DEFAULT NULL,
  version_no INT UNSIGNED NOT NULL DEFAULT 1,
  is_archived TINYINT(1) NOT NULL DEFAULT 0,
  archived_at TIMESTAMP NULL DEFAULT NULL,
  index_mode VARCHAR(20) NOT NULL DEFAULT 'native',
  bailian_file_id VARCHAR(128) NULL DEFAULT NULL,
  bailian_job_id VARCHAR(128) NULL DEFAULT NULL,
  index_status VARCHAR(24) NOT NULL DEFAULT 'pending',
  index_error VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_kb_scope_dept (scope_type, major_department_id, updated_at),
  INDEX idx_kb_archived_scope (is_archived, scope_type, major_department_id, updated_at),
  INDEX idx_kb_folder (folder_id, is_archived, updated_at),
  INDEX idx_kb_owner (owner_user_id, updated_at),
  INDEX idx_kb_bailian_file (bailian_file_id),
  INDEX idx_kb_status (index_status),
  CONSTRAINT fk_kb_doc_dept FOREIGN KEY (major_department_id) REFERENCES departments(id) ON DELETE SET NULL,
  CONSTRAINT fk_kb_doc_folder FOREIGN KEY (folder_id) REFERENCES kb_folders(id) ON DELETE SET NULL,
  CONSTRAINT fk_kb_doc_owner FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_doc_acl (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  document_id BIGINT UNSIGNED NOT NULL,
  target_type VARCHAR(16) NOT NULL,
  target_id INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_kb_acl (document_id, target_type, target_id),
  INDEX idx_kb_acl_target (target_type, target_id),
  CONSTRAINT fk_kb_acl_doc FOREIGN KEY (document_id) REFERENCES kb_documents(id) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS leadership_brief_cache (
  cache_key VARCHAR(160) NOT NULL PRIMARY KEY,
  fingerprint CHAR(64) NOT NULL,
  summaries_json MEDIUMTEXT NOT NULL,
  model VARCHAR(80) NOT NULL DEFAULT '',
  generated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_leadership_brief_updated (updated_at)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
