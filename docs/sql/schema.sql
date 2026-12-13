-- 拾彩 v0.1 设计样本。仅在空白的隔离测试库执行。正式变更由分批迁移管理。
BEGIN;
CREATE SCHEMA shicai;
SET LOCAL search_path = shicai, pg_catalog;

CREATE DOMAIN issue_code AS text CHECK (VALUE ~ '^[0-9]+$');
CREATE DOMAIN ball_color AS text CHECK (VALUE IN ('red', 'blue'));

-- 仅接受一维、下标从 1 开始、严格升序、无空值的集合。空集合仅供草稿使用。
CREATE FUNCTION valid_numbers(a integer[], ceiling_value integer, max_count integer)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT cardinality(a) <= max_count
       AND a = ARRAY(
           SELECT DISTINCT n FROM unnest(a) AS t(n)
           WHERE n BETWEEN 1 AND ceiling_value ORDER BY n
       )
$$;

CREATE DOMAIN red_six AS integer[]
    CHECK (cardinality(VALUE) = 6 AND valid_numbers(VALUE, 33, 6));
CREATE DOMAIN blue_one AS smallint CHECK (VALUE BETWEEN 1 AND 16);

-- 第 3 批接管既有公开快照。revision 对应一份完整的公开数据清单。
CREATE TABLE publication (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL CHECK (revision > 0),
    published_at timestamptz NOT NULL
);

CREATE TABLE issue (
    code issue_code PRIMARY KEY,
    sort_key bigint NOT NULL UNIQUE,
    previous_code issue_code UNIQUE REFERENCES issue(code),
    draw_date date NOT NULL,
    selection_from timestamptz,
    cutoff_at timestamptz,
    schedule_state text NOT NULL DEFAULT 'pending' CHECK (schedule_state IN ('pending', 'verified', 'suspended')),
    schedule_source text,
    schedule_checked_at timestamptz,
    sealed_at timestamptz,
    result_state text NOT NULL DEFAULT 'pending' CHECK (result_state IN ('pending', 'verified', 'review')),
    active_version integer,
    CHECK (code <> previous_code),
    CHECK (selection_from < cutoff_at),
    CHECK (schedule_state <> 'verified' OR
           (selection_from IS NOT NULL AND cutoff_at IS NOT NULL AND schedule_checked_at IS NOT NULL AND schedule_source IS NOT NULL)),
    EXCLUDE USING gist (tstzrange(selection_from, cutoff_at, '[)') WITH &&)
        WHERE (schedule_state = 'verified' AND sealed_at IS NULL),
    CHECK (result_state <> 'verified' OR active_version IS NOT NULL),
    CHECK (result_state <> 'pending' OR active_version IS NULL),
    CHECK (active_version IS NULL OR sealed_at IS NOT NULL)
);
CREATE INDEX issue_cutoff ON issue(cutoff_at) WHERE sealed_at IS NULL;

CREATE TABLE draw_revision (
    code issue_code NOT NULL REFERENCES issue(code),
    version integer NOT NULL CHECK (version > 0),
    reds red_six NOT NULL,
    blue blue_one NOT NULL,
    source_ref text NOT NULL,
    source_digest text NOT NULL,
    checked_at timestamptz NOT NULL,
    reason text NOT NULL,
    PRIMARY KEY (code, version)
);
ALTER TABLE issue ADD CONSTRAINT issue_active_result
    FOREIGN KEY (code, active_version) REFERENCES draw_revision(code, version);

-- 仅是时间与状态判定。真正写入时还须执行 DATABASE.md 的加锁、幂等、版本和归属校验。
CREATE FUNCTION can_confirm(i issue, at_time timestamptz)
RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
    SELECT i.schedule_state = 'verified' AND i.sealed_at IS NULL
       AND i.active_version IS NULL
       AND i.selection_from IS NOT NULL AND i.cutoff_at IS NOT NULL
       AND i.selection_from <= at_time AND at_time < i.cutoff_at
$$;

CREATE TABLE app_user (
    id uuid PRIMARY KEY,
    email_key text NOT NULL UNIQUE CHECK (length(btrim(email_key)) > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    sync_version bigint NOT NULL DEFAULT 0 CHECK (sync_version >= 0),
    sync_floor bigint NOT NULL DEFAULT 0 CHECK (sync_floor BETWEEN 0 AND sync_version)
);
CREATE TABLE auth_challenge (
    id uuid PRIMARY KEY,
    email_key text NOT NULL,
    code_mac bytea NOT NULL,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    CHECK (issued_at < expires_at)
);
CREATE INDEX challenge_recency ON auth_challenge(email_key, issued_at DESC);
CREATE INDEX challenge_expiry ON auth_challenge(expires_at);

CREATE TABLE auth_session (
    token_hash bytea PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES app_user(id),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (issued_at < expires_at)
);
CREATE INDEX sessions_user ON auth_session(user_id);
CREATE INDEX sessions_expiry ON auth_session(expires_at);

-- 每期只有一份正式号码单。删除历史时留下无号码的删除状态。
CREATE TABLE sheet (
    user_id uuid NOT NULL REFERENCES app_user(id),
    code issue_code NOT NULL REFERENCES issue(code),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    history_deleted_at timestamptz,
    PRIMARY KEY (user_id, code)
);
CREATE TABLE pick (
    user_id uuid NOT NULL,
    code issue_code NOT NULL,
    id uuid NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    reds red_six NOT NULL,
    blue blue_one NOT NULL,
    origin text NOT NULL CHECK (origin IN ('manual', 'random', 'ai', 'mixed')),
    imported boolean NOT NULL DEFAULT false,
    accepted_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, id),
    UNIQUE (user_id, code, position),
    FOREIGN KEY (user_id, code) REFERENCES sheet(user_id, code)
);

CREATE TABLE draft (
    user_id uuid NOT NULL REFERENCES app_user(id),
    id uuid NOT NULL,
    code issue_code NOT NULL REFERENCES issue(code),
    reds integer[] NOT NULL DEFAULT '{}' CHECK (valid_numbers(reds, 33, 6)),
    blue blue_one,
    rules jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(rules) = 'object'),
    origin text NOT NULL CHECK (origin IN ('manual', 'random', 'ai', 'mixed')),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, id)
);
CREATE INDEX draft_issue ON draft(user_id, code, updated_at DESC);

CREATE TABLE favorite (
    user_id uuid NOT NULL REFERENCES app_user(id),
    id uuid NOT NULL,
    label text NOT NULL,
    reds red_six NOT NULL,
    blue blue_one NOT NULL,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, id)
);

-- 分析与号码单各自独立。每个图形是一行，线的两个端点分别校验。
CREATE TABLE analysis (
    user_id uuid NOT NULL REFERENCES app_user(id),
    target issue_code NOT NULL REFERENCES issue(code),
    range_start issue_code NOT NULL REFERENCES issue(code),
    range_end issue_code NOT NULL REFERENCES issue(code),
    view_mode text NOT NULL,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, target)
);
CREATE TABLE mark (
    user_id uuid NOT NULL,
    target issue_code NOT NULL,
    id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('circle', 'line')),
    a_issue issue_code NOT NULL REFERENCES issue(code),
    a_color ball_color NOT NULL,
    a_num smallint NOT NULL,
    b_issue issue_code REFERENCES issue(code),
    b_color ball_color,
    b_num smallint,
    PRIMARY KEY (user_id, id),
    FOREIGN KEY (user_id, target) REFERENCES analysis(user_id, target) ON DELETE CASCADE,
    CHECK (a_num BETWEEN 1 AND CASE a_color WHEN 'red' THEN 33 ELSE 16 END),
    CHECK ((kind = 'circle' AND b_issue IS NULL AND b_color IS NULL AND b_num IS NULL)
        OR (kind = 'line' AND b_issue IS NOT NULL AND b_color IS NOT NULL AND b_num IS NOT NULL
            AND b_num BETWEEN 1 AND CASE b_color WHEN 'red' THEN 33 ELSE 16 END))
);
CREATE INDEX marks_target ON mark(user_id, target);

-- 同步游标按用户在事务内分配。只保存变化指针，不保存历史正文。
CREATE TABLE change_log (
    user_id uuid NOT NULL REFERENCES app_user(id),
    revision bigint NOT NULL CHECK (revision > 0),
    entity text NOT NULL CHECK (entity IN ('sheet', 'draft', 'favorite', 'analysis', 'conversation', 'memory')),
    entity_key text NOT NULL,
    removed boolean NOT NULL,
    PRIMARY KEY (user_id, revision, entity, entity_key)
);
CREATE TABLE write_receipt (
    user_id uuid NOT NULL REFERENCES app_user(id),
    request_id uuid NOT NULL,
    payload_mac bytea NOT NULL,
    entity text NOT NULL,
    entity_key text NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    accepted_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, request_id)
);
CREATE TABLE import_receipt (
    user_id uuid NOT NULL REFERENCES app_user(id),
    source_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('pick', 'draft', 'favorite', 'mark')),
    local_id uuid NOT NULL,
    payload_mac bytea NOT NULL,
    target_id uuid NOT NULL,
    imported_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, source_id, kind, local_id)
);

-- 第 4 批。长期记忆默认关闭。仅普通会话有持久消息。
ALTER TABLE app_user ADD COLUMN memory_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE app_user ADD COLUMN memory_version bigint NOT NULL DEFAULT 0 CHECK (memory_version >= 0);

CREATE TABLE preference (
    user_id uuid NOT NULL REFERENCES app_user(id),
    color ball_color NOT NULL,
    num smallint NOT NULL,
    choice text NOT NULL CHECK (choice IN ('like', 'keep', 'exclude')),
    confirmed_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, color, num),
    CHECK (num BETWEEN 1 AND CASE color WHEN 'red' THEN 33 ELSE 16 END)
);
CREATE TABLE conversation (
    user_id uuid NOT NULL REFERENCES app_user(id),
    id uuid NOT NULL,
    title text NOT NULL,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, id)
);
CREATE INDEX conversation_recent ON conversation(user_id, updated_at DESC);
CREATE TABLE message (
    user_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    ordinal bigint NOT NULL CHECK (ordinal > 0),
    role text NOT NULL CHECK (role IN ('user', 'assistant')),
    body text NOT NULL,
    cards jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(cards) = 'array'),
    code issue_code REFERENCES issue(code),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, conversation_id, ordinal),
    FOREIGN KEY (user_id, conversation_id) REFERENCES conversation(user_id, id) ON DELETE CASCADE
);

-- 临时请求仅留必要的计次元数据。预算单位使用统一的整数最小计费单位。
CREATE TABLE ai_request (
    subject_mac bytea NOT NULL,
    request_id uuid NOT NULL,
    window_id text NOT NULL,
    state text NOT NULL CHECK (state IN ('reserved', 'success', 'failed', 'uncertain')),
    reserved_units bigint NOT NULL CHECK (reserved_units >= 0),
    charged_units bigint CHECK (charged_units >= 0),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (subject_mac, request_id),
    CHECK (created_at < expires_at),
    CHECK (state NOT IN ('success', 'failed') OR charged_units IS NOT NULL)
);
CREATE INDEX ai_subject_window ON ai_request(subject_mac, window_id, state);
CREATE INDEX ai_budget_window ON ai_request(window_id, state);
CREATE INDEX ai_cleanup ON ai_request(expires_at);
COMMIT;
