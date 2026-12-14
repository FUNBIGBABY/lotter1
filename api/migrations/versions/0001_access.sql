-- The application needs a share lock before checking a cutoff, but must not
-- have UPDATE privileges on schedules or draws.
CREATE FUNCTION shicai.lock_issue(target shicai.issue_code)
RETURNS SETOF shicai.issue LANGUAGE sql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog AS $$
    SELECT i.* FROM shicai.issue i WHERE i.code = target FOR SHARE
$$;

REVOKE ALL ON SCHEMA shicai FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA shicai FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA shicai FROM PUBLIC;
GRANT USAGE ON SCHEMA shicai TO shicai_reader, shicai_sync, shicai_auth, shicai_app;
GRANT SELECT ON publication, issue, draw_revision TO shicai_reader, shicai_sync, shicai_app;
GRANT INSERT, UPDATE ON publication, issue TO shicai_sync;
GRANT INSERT ON draw_revision TO shicai_sync;
GRANT EXECUTE ON FUNCTION valid_numbers(integer[], integer, integer) TO shicai_sync, shicai_app;
GRANT EXECUTE ON FUNCTION can_confirm(issue, timestamptz), lock_issue(issue_code) TO shicai_app;

-- The login service resolves the identity. Only that service sees the email
-- key and authentication state. It has no access to personal picks.
GRANT SELECT (id, email_key, created_at), INSERT (id, email_key) ON app_user TO shicai_auth;
GRANT SELECT, INSERT, DELETE ON auth_session, auth_challenge TO shicai_auth;
GRANT UPDATE (attempts, consumed_at) ON auth_challenge TO shicai_auth;
GRANT UPDATE (revoked_at) ON auth_session TO shicai_auth;
ALTER TABLE app_user ENABLE ROW LEVEL SECURITY;
CREATE POLICY account_login ON app_user TO shicai_auth USING (true) WITH CHECK (true);

-- An unset or transaction-reset setting matches no rows. Only the trusted
-- backend may choose this UUID, after verifying the user's session.
GRANT SELECT (id, sync_version, sync_floor), UPDATE (sync_version, sync_floor) ON app_user TO shicai_app;
CREATE POLICY account_self ON app_user TO shicai_app
    USING (id = nullif(current_setting('shicai.user_id', true), '')::uuid)
    WITH CHECK (id = nullif(current_setting('shicai.user_id', true), '')::uuid);
GRANT SELECT, INSERT ON sheet, change_log, write_receipt, import_receipt TO shicai_app;
GRANT UPDATE (version, history_deleted_at) ON sheet TO shicai_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON pick, draft, favorite, analysis, mark TO shicai_app;
DO $policies$
DECLARE
    relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['sheet','pick','draft','favorite','analysis','mark',
                                      'change_log','write_receipt','import_receipt']
    LOOP
        EXECUTE format('ALTER TABLE shicai.%I ENABLE ROW LEVEL SECURITY', relation);
        EXECUTE format($policy$
            CREATE POLICY account_self ON shicai.%I TO shicai_app
            USING (user_id = nullif(current_setting('shicai.user_id', true), '')::uuid)
            WITH CHECK (user_id = nullif(current_setting('shicai.user_id', true), '')::uuid)
        $policy$, relation);
    END LOOP;
END
$policies$;
