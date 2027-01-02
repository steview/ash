# Shelf

A small service for a lending library: its books, over HTTP, kept in Postgres.

| Request           | What it does                                         |
| ----------------- | ---------------------------------------------------- |
| `GET /books`      | Lists the books, by title                            |
| `POST /books`     | Adds one, from `{ "title": "...", "author": "..." }` |
| `GET /books/{id}` | Shows one                                            |

```sh
docker compose up --detach
export DATABASE_URL=postgres://shelf:shelf@localhost:5432/shelf
uv run uvicorn shelf.app:app
```

`uv run pytest` must pass. It needs `DATABASE_URL`, and gives each test a schema of its own.

## Conventions

- A change to the database is a new file in `migrations/`. Files there are never edited once merged.
- Errors are JSON, as `{ "detail": "..." }`: 404 for something that isn't there, 409 for something that can't be done now, 422 for bad input.
- Every endpoint has tests that go through HTTP.
