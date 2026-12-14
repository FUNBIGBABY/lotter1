"""Bind a staged draw stream and its current writer to one publication manifest."""

from alembic import op

revision = "0002_handover"
down_revision = "0001_batch3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE shicai.publication
            ADD COLUMN stream_id uuid NOT NULL DEFAULT gen_random_uuid(),
            ADD COLUMN writer_id uuid
    """)


def downgrade() -> None:
    conn = op.get_bind()
    conn.exec_driver_sql("LOCK TABLE shicai.publication IN ACCESS EXCLUSIVE MODE")
    if conn.exec_driver_sql("SELECT EXISTS (SELECT FROM shicai.publication)").scalar_one():
        raise RuntimeError("Refusing to remove an existing publication identity")
    op.execute("ALTER TABLE shicai.publication DROP COLUMN writer_id, DROP COLUMN stream_id")
