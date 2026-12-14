"""Read a single reservation window without exposing individual receipts."""

from alembic import op

revision = "0007_reports"
down_revision = "0006_quota"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE FUNCTION shicai.ai_daily_totals(target_window text)
        RETURNS TABLE (success bigint, failed bigint, reserved bigint, uncertain bigint,
                       charged_units numeric, held_units numeric)
        LANGUAGE sql STABLE STRICT SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp AS $$
            SELECT count(*) FILTER (WHERE r.state = 'success'),
                   count(*) FILTER (WHERE r.state = 'failed'),
                   count(*) FILTER (WHERE r.state = 'reserved'),
                   count(*) FILTER (WHERE r.state = 'uncertain'),
                   coalesce(sum(r.charged_units), 0),
                   coalesce(sum(r.reserved_units) FILTER (WHERE r.charged_units IS NULL), 0)
            FROM shicai.ai_request AS r WHERE r.window_id = target_window
        $$
    """)
    op.execute("REVOKE ALL ON FUNCTION shicai.ai_daily_totals(text) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION shicai.ai_daily_totals(text) TO shicai_app")


def downgrade() -> None:
    op.execute("DROP FUNCTION shicai.ai_daily_totals(text)")
