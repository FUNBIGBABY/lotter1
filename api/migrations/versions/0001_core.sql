-- 第 3 批。由 Alembic 在单个事务中执行，使用独立的 shicai 模式。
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
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    published_at timestamptz NOT NULL
);

CREATE TABLE issue (
    code issue_code PRIMARY KEY,
    sort_key bigint NOT NULL UNIQUE,
    previous_code issue_code UNIQUE REFERENCES issue(code),
    draw_date date NOT NULL UNIQUE,
    selection_from timestamptz,
    cutoff_at timestamptz,
    schedule_state text NOT NULL DEFAULT 'pending' CHECK (schedule_state IN ('pending', 'verified', 'suspended')),
    schedule_source text,
    schedule_checked_at timestamptz,
    sealed_at timestamptz,
    result_state text NOT NULL DEFAULT 'pending' CHECK (result_state IN ('pending', 'verified', 'review')),
    active_version bigint,
    result_observed_at timestamptz,
    review_reason text CHECK (review_reason IN ('invalid', 'conflict')),
    CHECK (review_reason IS NULL OR result_state = 'review'),
    CHECK (code <> previous_code),
    CHECK (selection_from < cutoff_at),
    CHECK (schedule_state <> 'verified' OR
           (selection_from IS NOT NULL AND cutoff_at IS NOT NULL AND schedule_checked_at IS NOT NULL
            AND schedule_source IS NOT NULL AND btrim(schedule_source) <> '')),
    CHECK (schedule_state <> 'verified' OR sealed_at IS NULL OR sealed_at >= cutoff_at),
    EXCLUDE USING gist (tstzrange(selection_from, cutoff_at, '[)') WITH &&)
        WHERE (schedule_state = 'verified'),
    CHECK (result_state <> 'verified' OR active_version IS NOT NULL),
    CHECK (result_state <> 'pending' OR active_version IS NULL),
    CHECK (active_version IS NULL OR sealed_at IS NOT NULL)
);
CREATE INDEX issue_cutoff ON issue(cutoff_at) WHERE sealed_at IS NULL;

CREATE TABLE draw_revision (
    code issue_code NOT NULL REFERENCES issue(code),
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    reds red_six NOT NULL,
    blue blue_one NOT NULL,
    source_ref text NOT NULL CHECK (btrim(source_ref) <> ''),
    -- 旧快照缺少来源摘要和修订原因时原样保留，不生成代替值。
    source_digest text CHECK (source_digest ~ '^[a-f0-9]{64}$'),
    checked_at timestamptz NOT NULL,
    reason text,
    PRIMARY KEY (code, version)
);
ALTER TABLE issue ADD CONSTRAINT issue_active_result
    FOREIGN KEY (code, active_version) REFERENCES draw_revision(code, version);

-- 同步允许补上原本缺失的前驱。已确认的身份、封存时间和截止安排不能改写。
CREATE FUNCTION guard_issue_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF (NEW.code, NEW.sort_key, NEW.draw_date) IS DISTINCT FROM (OLD.code, OLD.sort_key, OLD.draw_date)
       OR (OLD.previous_code IS NOT NULL AND NEW.previous_code IS DISTINCT FROM OLD.previous_code) THEN
        RAISE EXCEPTION '已发布期次的身份或前驱不能改写' USING ERRCODE = '23514';
    END IF;
    IF OLD.sealed_at IS NOT NULL AND NEW.sealed_at IS DISTINCT FROM OLD.sealed_at THEN
        RAISE EXCEPTION '已封存期次不能重新开放或修改封存时间' USING ERRCODE = '23514';
    END IF;
    IF (OLD.sealed_at IS NOT NULL OR (OLD.schedule_state = 'verified' AND OLD.cutoff_at <= clock_timestamp()))
       AND (NEW.schedule_state, NEW.selection_from, NEW.cutoff_at, NEW.schedule_source, NEW.schedule_checked_at)
           IS DISTINCT FROM
           (OLD.schedule_state, OLD.selection_from, OLD.cutoff_at, OLD.schedule_source, OLD.schedule_checked_at) THEN
        RAISE EXCEPTION '已截止期次不能改写安排' USING ERRCODE = '23514';
    END IF;
    IF OLD.active_version IS NOT NULL AND (NEW.active_version IS NULL OR NEW.active_version < OLD.active_version) THEN
        RAISE EXCEPTION '更正结果必须追加新版本' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER guard_issue_update BEFORE UPDATE ON issue
    FOR EACH ROW EXECUTE FUNCTION guard_issue_update();

-- AFTER INSERT 保留主键和外键的原生错误，允许同一批次写入多个连续版本。
CREATE FUNCTION guard_revision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION '已发布的开奖版本不能改写或删除' USING ERRCODE = '23514';
    END IF;
    IF NEW.version > 1 AND NOT EXISTS (
        SELECT FROM shicai.draw_revision WHERE code = NEW.code AND version = NEW.version - 1
            AND checked_at <= NEW.checked_at
    ) THEN
        RAISE EXCEPTION '开奖版本必须连续且核验时间不能倒退' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
        SELECT FROM shicai.issue WHERE code = NEW.code
          AND (NEW.checked_at < sealed_at OR (NEW.checked_at AT TIME ZONE 'Asia/Shanghai')::date < draw_date)
    ) THEN
        RAISE EXCEPTION '核验时间不能早于封存时间或开奖日' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER check_new_revision AFTER INSERT ON draw_revision
    FOR EACH ROW EXECUTE FUNCTION guard_revision();
CREATE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON draw_revision
    FOR EACH ROW EXECUTE FUNCTION guard_revision();

-- 仅是时间与状态判定。真正写入时还须执行 DATABASE.md 的加锁、幂等、版本和归属校验。
CREATE FUNCTION can_confirm(i issue, at_time timestamptz)
RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
    SELECT i.schedule_state = 'verified' AND i.sealed_at IS NULL
       AND i.result_state = 'pending' AND i.active_version IS NULL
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
    email_key text NOT NULL CHECK (btrim(email_key) <> ''),
    code_mac bytea NOT NULL CHECK (octet_length(code_mac) > 0),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    CHECK (issued_at < expires_at)
);
CREATE INDEX challenge_recency ON auth_challenge(email_key, issued_at DESC);
CREATE INDEX challenge_expiry ON auth_challenge(expires_at);

CREATE TABLE auth_session (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) > 0),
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
    entity text NOT NULL CHECK (entity IN ('sheet', 'draft', 'favorite', 'analysis')),
    entity_key text NOT NULL,
    removed boolean NOT NULL,
    PRIMARY KEY (user_id, revision, entity, entity_key)
);
CREATE TABLE write_receipt (
    user_id uuid NOT NULL REFERENCES app_user(id),
    request_id uuid NOT NULL,
    payload_mac bytea NOT NULL CHECK (octet_length(payload_mac) > 0),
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
    payload_mac bytea NOT NULL CHECK (octet_length(payload_mac) > 0),
    target_id uuid NOT NULL,
    imported_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, source_id, kind, local_id)
);
