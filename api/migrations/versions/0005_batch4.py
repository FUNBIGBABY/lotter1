"""Batch 4 ordinary conversations, opt-in preferences and request accounting."""

from pathlib import Path

from alembic import op

revision = "0005_batch4"
down_revision = "0004_imports"
branch_labels = None
depends_on = None


def upgrade() -> None:
    sql = Path(__file__).with_suffix(".sql").read_text(encoding="utf-8")
    op.get_bind().exec_driver_sql(sql, execution_options={"no_parameters": True})


def downgrade() -> None:
    # The owner sees all rows, including preferences hidden by a disabled switch.
    # Keep every lock until both the schema and version change have committed.
    conn = op.get_bind()
    conn.exec_driver_sql("""
        LOCK TABLE shicai.app_user, shicai.preference, shicai.conversation,
                   shicai.message, shicai.ai_request IN ACCESS EXCLUSIVE MODE
    """)
    if conn.exec_driver_sql("""
        SELECT EXISTS (SELECT FROM shicai.app_user WHERE memory_enabled OR memory_version <> 0)
            OR EXISTS (SELECT FROM shicai.preference)
            OR EXISTS (SELECT FROM shicai.conversation)
            OR EXISTS (SELECT FROM shicai.message)
            OR EXISTS (SELECT FROM shicai.ai_request)
    """).scalar_one():
        raise RuntimeError("Refusing to remove existing batch 4 data or memory settings")
    op.execute("DROP TABLE shicai.message, shicai.conversation, shicai.preference, shicai.ai_request")
    op.execute("ALTER TABLE shicai.app_user DROP COLUMN memory_enabled, DROP COLUMN memory_version")
