"""Retain ordered import outcomes without retaining the submitted numbers."""

from alembic import op

revision = "0004_imports"
down_revision = "0003_auth"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A rejected first batch still needs a replayable result at cursor zero.
    # Existing table-level SELECT/INSERT and account RLS cover the new column.
    op.execute("""
        ALTER TABLE shicai.write_receipt
            ADD COLUMN import_statuses text[],
            DROP CONSTRAINT write_receipt_revision_check,
            ADD CONSTRAINT write_receipt_revision_check CHECK (
                revision > 0 OR (revision = 0 AND import_statuses IS NOT NULL)
            ),
            ADD CONSTRAINT write_receipt_import_statuses_check CHECK (
                import_statuses IS NULL OR (
                    entity = 'import' AND cardinality(import_statuses) BETWEEN 1 AND 2001
                    AND array_ndims(import_statuses) = 1 AND array_lower(import_statuses, 1) = 1
                    AND import_statuses <@ ARRAY['imported', 'duplicate', 'conflict',
                                                'closed', 'unknown_issue', 'invalid']
                )
            )
    """)


def downgrade() -> None:
    conn = op.get_bind()
    conn.exec_driver_sql("LOCK TABLE shicai.write_receipt IN ACCESS EXCLUSIVE MODE")
    if conn.exec_driver_sql("""
        SELECT EXISTS (SELECT FROM shicai.write_receipt WHERE import_statuses IS NOT NULL)
    """).scalar_one():
        raise RuntimeError("Refusing to remove existing import outcomes")
    op.execute("""
        ALTER TABLE shicai.write_receipt
            DROP CONSTRAINT write_receipt_revision_check,
            DROP COLUMN import_statuses,
            ADD CONSTRAINT write_receipt_revision_check CHECK (revision > 0)
    """)
