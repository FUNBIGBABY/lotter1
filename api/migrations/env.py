"""Migrations have a dedicated identity and never inherit an API connection."""

import os

import psycopg
from alembic import context
from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool


def migrate() -> None:
    if context.is_offline_mode():
        raise RuntimeError("Migration checks require an online connection")
    dsn = os.environ.get("SHICAI_MIGRATION_DSN", "").strip()
    if not dsn:
        raise RuntimeError("Set SHICAI_MIGRATION_DSN for the dedicated database")
    engine = create_engine(
        "postgresql+psycopg://", poolclass=NullPool, hide_parameters=True,
        creator=lambda: psycopg.connect(dsn, connect_timeout=5, application_name="shicai-migrate"),
    )
    with engine.begin() as conn:
        if conn.dialect.server_version_info[0] != 16:
            raise RuntimeError("This migration targets PostgreSQL 16")
        conn.exec_driver_sql("SET LOCAL lock_timeout = '5s'")
        conn.exec_driver_sql("SET LOCAL search_path = pg_catalog, public")
        conn.exec_driver_sql("SELECT pg_advisory_xact_lock(1936222563, 1)")
        if not conn.exec_driver_sql("""
            SELECT current_user = 'shicai_owner' AND NOT rolsuper AND NOT rolbypassrls
              AND NOT rolcreatedb AND NOT rolcreaterole
            FROM pg_roles WHERE rolname = current_user
        """).scalar_one():
            raise RuntimeError("Use the unprivileged shicai_owner migration role")
        context.configure(connection=conn, version_table_schema="public",
                          version_table="shicai_alembic_version")
        with context.begin_transaction():
            context.run_migrations()


migrate()
