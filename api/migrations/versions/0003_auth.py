"""A verified address may be used once to confirm creation of a new account."""

from alembic import op

revision = "0003_auth"
down_revision = "0002_handover"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE shicai.auth_challenge ADD COLUMN registration_hash bytea
        CHECK (registration_hash IS NULL OR
               (consumed_at IS NOT NULL AND octet_length(registration_hash) = 32))
    """)
    op.execute("""
        CREATE UNIQUE INDEX pending_registration ON shicai.auth_challenge (registration_hash)
        WHERE registration_hash IS NOT NULL
    """)
    op.execute("GRANT UPDATE (registration_hash) ON shicai.auth_challenge TO shicai_auth")


def downgrade() -> None:
    conn = op.get_bind()
    conn.exec_driver_sql("LOCK TABLE shicai.auth_challenge IN ACCESS EXCLUSIVE MODE")
    if conn.exec_driver_sql("""
        SELECT EXISTS (SELECT FROM shicai.auth_challenge WHERE registration_hash IS NOT NULL)
    """).scalar_one():
        raise RuntimeError("Refusing to remove pending account confirmations")
    op.execute("ALTER TABLE shicai.auth_challenge DROP COLUMN registration_hash")
