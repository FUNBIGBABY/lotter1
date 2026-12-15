"""Loopback PostgreSQL 16 tools shared by rehearsals and the local launcher."""

import os
import secrets
import socket
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

API = Path(__file__).resolve().parents[1]
ROLES = ("shicai_owner", "shicai_reader", "shicai_sync", "shicai_auth", "shicai_app")


class Cluster:
    """Always runs a private server, never connects to a caller-provided DSN."""

    def __init__(self, binaries: Path, root: Path):
        self.bin, self.root = binaries.resolve(), root
        self.data = root / "cluster"
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.passwords = {role: secrets.token_hex(24) for role in ("postgres", *ROLES)}

    def run(self, name, *args, owner=False):
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
        if owner:
            env.update(PGUSER="shicai_owner", PGPASSWORD=self.passwords["shicai_owner"],
                       PGHOST="127.0.0.1", PGPORT=str(self.port), PGCONNECT_TIMEOUT="5")
        exe = self.bin / (name + ".exe" if os.name == "nt" else name)
        # A detached Windows server can inherit pg_ctl's output handles. Pipes
        # would keep communicate() waiting for EOF until the server stops.
        output = subprocess.DEVNULL if name == "pg_ctl" else subprocess.PIPE
        result = subprocess.run([exe, *args], env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                                timeout=60, encoding="utf-8", errors="replace")
        if result.returncode:
            raise RuntimeError(f"{name} failed ({result.returncode}): {(result.stderr or '')[-900:]}")
        return (result.stdout or "").strip()

    def dsn(self, role="shicai_owner", db="trial"):
        return make_conninfo(host="127.0.0.1", hostaddr="127.0.0.1", port=self.port,
                             dbname=db, user=role, password=self.passwords[role], connect_timeout=5,
                             sslmode="disable", options="-c timezone=UTC -c statement_timeout=10000")

    def connect(self, role="shicai_owner", db="trial"):
        return psycopg.connect(self.dsn(role, db), autocommit=True)

    def provision(self, databases=("trial", "restored", "reference")):
        with self.connect("postgres", "postgres") as admin:
            admin.execute((API / "migrations/roles.sql").read_text(encoding="utf8"))
            for role in ROLES:
                admin.execute(sql.SQL("ALTER ROLE {} LOGIN PASSWORD {}").format(
                    sql.Identifier(role), sql.Literal(self.passwords[role])))
            for name in databases:
                ident = sql.Identifier(name)
                admin.execute(sql.SQL("CREATE DATABASE {} OWNER shicai_owner").format(ident))
                admin.execute(sql.SQL("REVOKE ALL ON DATABASE {} FROM PUBLIC").format(ident))
                admin.execute(sql.SQL("GRANT CONNECT ON DATABASE {} TO shicai_reader, shicai_sync, "
                                      "shicai_auth, shicai_app").format(ident))

    def check_version(self):
        if not self.run("postgres", "--version").startswith("postgres (PostgreSQL) 16."):
            raise RuntimeError("Expected a PostgreSQL 16 bin directory")

    def initialize(self):
        password = self.root / "admin.pw"
        try:
            password.write_text(self.passwords["postgres"] + "\n", encoding="ascii")
            self.run("initdb", "-D", self.data, "-U", "postgres", "--pwfile", password,
                     "--auth=scram-sha-256", "--no-locale", "--encoding=UTF8")
        finally:
            password.unlink(missing_ok=True)
        with (self.data / "postgresql.conf").open("a", encoding="ascii") as conf:
            conf.write(f"""
listen_addresses = '127.0.0.1'
port = {self.port}
unix_socket_directories = ''
max_connections = 16
shared_buffers = '32MB'
work_mem = '1MB'
maintenance_work_mem = '16MB'
log_statement = 'none'
log_min_error_statement = 'panic'
""")

    def start_server(self):
        # Each restart picks a fresh port. Override the saved settings even on
        # a restored cluster, so it can never listen outside loopback.
        self.run("pg_ctl", "-D", self.data, "-l", self.root / "server.log",
                 "-o", f"-h 127.0.0.1 -p {self.port}", "-w", "-t", "30", "start")

    def start(self):
        self.check_version()
        self.initialize()
        self.start_server()

    def stop(self):
        self.run("pg_ctl", "-D", self.data, "-w", "-m", "fast", "stop")


@contextmanager
def temporary_postgres(binaries: Path):
    work = API / "var"
    work.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="pg-check-", dir=work) as tmp:
        cluster = Cluster(binaries, Path(tmp))
        try:
            cluster.start()
            cluster.provision()
            yield cluster
        finally:
            if (cluster.data / "postmaster.pid").exists():
                cluster.stop()
