"""Window budget totals and bounded expiry without exposing other guests' rows."""

from alembic import op

revision = "0006_quota"
down_revision = "0005_batch4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Only the owner can see all subjects. Neither function returns identities
    # or request details. Runtime roles retain the existing table RLS and ACLs.
    op.execute("""
        CREATE FUNCTION shicai.ai_budget_used(target_window text)
        RETURNS numeric LANGUAGE sql STABLE STRICT SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp AS $$
            SELECT coalesce(sum(coalesce(charged_units, reserved_units)), 0)
            FROM shicai.ai_request WHERE window_id = target_window
        $$
    """)
    op.execute("""
        CREATE FUNCTION shicai.cleanup_ai_requests(cutoff timestamptz, batch_size integer)
        RETURNS bigint LANGUAGE sql VOLATILE STRICT SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp AS $$
            WITH expired AS (
                SELECT subject_mac, request_id FROM shicai.ai_request
                WHERE expires_at <= least(cutoff, statement_timestamp())
                  AND state IN ('success', 'failed')
                ORDER BY expires_at LIMIT greatest(0, least(batch_size, 32))
                FOR UPDATE SKIP LOCKED
            ), removed AS (
                DELETE FROM shicai.ai_request r USING expired e
                WHERE (r.subject_mac, r.request_id) = (e.subject_mac, e.request_id)
                RETURNING 1
            )
            SELECT count(*) FROM removed
        $$
    """)
    op.execute("""
        REVOKE ALL ON FUNCTION shicai.ai_budget_used(text),
            shicai.cleanup_ai_requests(timestamptz, integer) FROM PUBLIC
    """)
    op.execute("""
        GRANT EXECUTE ON FUNCTION shicai.ai_budget_used(text),
            shicai.cleanup_ai_requests(timestamptz, integer) TO shicai_app
    """)


def downgrade() -> None:
    # Keep all accounting rows and their original access controls.
    op.execute("""
        DROP FUNCTION shicai.ai_budget_used(text),
            shicai.cleanup_ai_requests(timestamptz, integer)
    """)
