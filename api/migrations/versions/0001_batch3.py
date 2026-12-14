"""Batch 3 public data, authentication, personal records and sync receipts."""

from pathlib import Path

from alembic import op

revision = "0001_batch3"
down_revision = None
branch_labels = None
depends_on = None

TABLES = (
    "publication", "issue", "draw_revision", "app_user", "auth_challenge", "auth_session",
    "sheet", "pick", "draft", "favorite", "analysis", "mark", "change_log",
    "write_receipt", "import_receipt",
)


def run_script(name: str) -> None:
    sql = Path(__file__).with_name(name).read_text(encoding="utf-8")
    op.get_bind().exec_driver_sql(sql, execution_options={"no_parameters": True})


def upgrade() -> None:
    conn = op.get_bind()
    if conn.exec_driver_sql("""
        SELECT count(*) FROM pg_roles
        WHERE rolname IN ('shicai_reader','shicai_sync','shicai_auth','shicai_app')
          AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
    """).scalar_one() != 4:
        raise RuntimeError("Provision the four restricted runtime roles before upgrading")
    run_script("0001_core.sql")
    run_script("0001_access.sql")


def downgrade() -> None:
    # An operational rollback with real data must keep the database intact.
    conn = op.get_bind()
    tables = ", ".join(f"shicai.{name}" for name in TABLES)
    conn.exec_driver_sql(f"LOCK TABLE {tables} IN ACCESS EXCLUSIVE MODE")
    for name in TABLES:
        if conn.exec_driver_sql(f"SELECT EXISTS (SELECT FROM shicai.{name})").scalar_one():
            raise RuntimeError("Refusing to downgrade a nonempty shicai database")
    conn.exec_driver_sql("DROP FUNCTION shicai.lock_issue(shicai.issue_code)")
    run_script("0001_down.sql")
