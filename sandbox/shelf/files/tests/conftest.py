import os
from collections.abc import Iterator
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.conninfo import make_conninfo

from shelf.app import app


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    """The service, with an empty database schema of its own."""
    url = os.environ["DATABASE_URL"]
    schema = f"test_{uuid4().hex}"
    with psycopg.connect(url, autocommit=True) as db:
        db.execute(f"CREATE SCHEMA {schema}")
        monkeypatch.setenv("DATABASE_URL", make_conninfo(url, options=f"-csearch_path={schema}"))
        with TestClient(app) as client:
            yield client
        db.execute(f"DROP SCHEMA {schema} CASCADE")
