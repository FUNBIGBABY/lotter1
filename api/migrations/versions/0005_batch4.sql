-- Ordinary history is independent of the memory switch and of any saved picks.
ALTER TABLE shicai.app_user
    ADD COLUMN memory_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN memory_version bigint NOT NULL DEFAULT 0 CHECK (memory_version >= 0);

CREATE TABLE shicai.preference (
    user_id uuid NOT NULL REFERENCES shicai.app_user(id),
    color shicai.ball_color NOT NULL,
    num smallint NOT NULL,
    choice text NOT NULL CHECK (choice IN ('like', 'keep', 'exclude')),
    confirmed_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, color, num),
    CHECK (num BETWEEN 1 AND CASE color WHEN 'red' THEN 33 ELSE 16 END)
);

CREATE TABLE shicai.conversation (
    user_id uuid NOT NULL REFERENCES shicai.app_user(id),
    id uuid NOT NULL,
    title text NOT NULL CHECK (btrim(title) <> ''),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, id)
);
CREATE INDEX conversation_recent ON shicai.conversation(user_id, updated_at DESC, id);

CREATE TABLE shicai.message (
    user_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    ordinal bigint NOT NULL CHECK (ordinal > 0),
    role text NOT NULL CHECK (role IN ('user', 'assistant')),
    body text NOT NULL,
    cards jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(cards) = 'array'),
    code shicai.issue_code REFERENCES shicai.issue(code),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, conversation_id, ordinal),
    FOREIGN KEY (user_id, conversation_id)
        REFERENCES shicai.conversation(user_id, id) ON DELETE CASCADE,
    CHECK (cards = '[]' OR code IS NOT NULL),
    CHECK (btrim(body) <> '' OR cards <> '[]')
);

-- Only accounting metadata is shared by guests, ordinary and temporary requests.
CREATE TABLE shicai.ai_request (
    subject_mac bytea NOT NULL CHECK (octet_length(subject_mac) = 32),
    request_id uuid NOT NULL,
    window_id text NOT NULL CHECK (btrim(window_id) <> ''),
    state text NOT NULL CHECK (state IN ('reserved', 'success', 'failed', 'uncertain')),
    reserved_units bigint NOT NULL CHECK (reserved_units >= 0),
    charged_units bigint CHECK (charged_units >= 0),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (subject_mac, request_id),
    CHECK (isfinite(created_at) AND created_at < expires_at AND isfinite(expires_at)),
    CHECK ((state IN ('success', 'failed')) = (charged_units IS NOT NULL))
);
CREATE INDEX ai_subject_window ON shicai.ai_request(subject_mac, window_id, state);
CREATE INDEX ai_budget_window ON shicai.ai_request(window_id, state);
CREATE INDEX ai_cleanup ON shicai.ai_request(expires_at);

REVOKE ALL ON shicai.preference, shicai.conversation, shicai.message, shicai.ai_request FROM PUBLIC;
GRANT SELECT (memory_enabled, memory_version), UPDATE (memory_enabled, memory_version)
    ON shicai.app_user TO shicai_app;
GRANT SELECT, INSERT, UPDATE (choice, confirmed_at), DELETE ON shicai.preference TO shicai_app;
GRANT SELECT, INSERT, UPDATE (title, version, updated_at), DELETE ON shicai.conversation TO shicai_app;
GRANT SELECT, INSERT ON shicai.message TO shicai_app;
GRANT SELECT, INSERT, UPDATE (state, charged_units) ON shicai.ai_request TO shicai_app;

-- When no separate WITH CHECK is specified the same predicate applies to writes.
ALTER TABLE shicai.conversation ENABLE ROW LEVEL SECURITY;
CREATE POLICY account_self ON shicai.conversation TO shicai_app
    USING (user_id = nullif(current_setting('shicai.user_id', true), '')::uuid);
ALTER TABLE shicai.message ENABLE ROW LEVEL SECURITY;
CREATE POLICY account_self ON shicai.message TO shicai_app
    USING (user_id = nullif(current_setting('shicai.user_id', true), '')::uuid);
ALTER TABLE shicai.preference ENABLE ROW LEVEL SECURITY;
CREATE POLICY account_self ON shicai.preference TO shicai_app
    USING (user_id = nullif(current_setting('shicai.user_id', true), '')::uuid
        AND EXISTS (SELECT FROM shicai.app_user u WHERE u.id = user_id AND u.memory_enabled));

-- A verified account alone cannot access a ledger. The trusted server must set
-- the HMAC-SHA256 digest (hex) for this transaction, including for guest limits.
ALTER TABLE shicai.ai_request ENABLE ROW LEVEL SECURITY;
CREATE POLICY request_subject ON shicai.ai_request TO shicai_app
    USING (subject_mac = decode(nullif(current_setting('shicai.subject_mac', true), ''), 'hex'));
