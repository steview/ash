"""The database: how to reach it, and its migrations."""

import os
from collections.abc import Iterator
from pathlib import Path

import psycopg
from psycopg.rows import DictRow, dict_row

MIGRATIONS = Path(__file__).parents[2] / "migrations"

type Connection = psycopg.Connection[DictRow]


def connect() -> Iterator[Connection]:
    """A connection for one request, whose work is kept only if nothing goes wrong."""
    with psycopg.connect(os.environ["DATABASE_URL"], row_factory=dict_row) as db:
        yield db


def migrate(db: Connection) -> None:
    """Runs the migrations this database hasn't had, in order."""
    db.execute("CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY)")
    done = {row["name"] for row in db.execute("SELECT name FROM migrations")}
    for file in sorted(MIGRATIONS.glob("*.sql")):
        if file.name not in done:
            db.execute(file.read_bytes())
            db.execute("INSERT INTO migrations VALUES (%s)", [file.name])
