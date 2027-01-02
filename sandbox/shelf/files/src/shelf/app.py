"""The service's HTTP endpoints."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, contextmanager
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, StringConstraints

from shelf.db import Connection, connect, migrate

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Db = Annotated[Connection, Depends(connect)]


class NewBook(BaseModel):
    title: Text
    author: Text


class Book(NewBook):
    id: int


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    with contextmanager(connect)() as db:
        migrate(db)
    yield


app = FastAPI(title="Shelf", lifespan=lifespan)


@app.get("/books")
def list_books(db: Db) -> list[Book]:
    rows = db.execute("SELECT id, title, author FROM books ORDER BY title, id")
    return [Book(**row) for row in rows]


@app.post("/books", status_code=201)
def add_book(book: NewBook, db: Db) -> Book:
    row = db.execute(
        "INSERT INTO books (title, author) VALUES (%s, %s) RETURNING id, title, author",
        [book.title, book.author],
    ).fetchone()
    assert row
    return Book(**row)


@app.get("/books/{book_id}")
def show_book(book_id: int, db: Db) -> Book:
    row = db.execute("SELECT id, title, author FROM books WHERE id = %s", [book_id]).fetchone()
    if not row:
        raise HTTPException(404, "There is no such book")
    return Book(**row)
