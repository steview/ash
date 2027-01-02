from fastapi.testclient import TestClient

EMMA = {"title": "Emma", "author": "Jane Austen"}
DUNE = {"title": "Dune", "author": "Frank Herbert"}


def test_adds_a_book_and_shows_it(client: TestClient) -> None:
    added = client.post("/books", json=EMMA)
    assert added.status_code == 201
    book = added.json()
    assert book == {"id": book["id"], **EMMA}
    assert client.get(f"/books/{book['id']}").json() == book


def test_lists_books_by_title(client: TestClient) -> None:
    assert client.get("/books").json() == []
    for book in (EMMA, DUNE):
        client.post("/books", json=book)
    assert [b["title"] for b in client.get("/books").json()] == ["Dune", "Emma"]


def test_refuses_a_book_without_a_title(client: TestClient) -> None:
    assert client.post("/books", json={**EMMA, "title": " "}).status_code == 422


def test_says_when_there_is_no_such_book(client: TestClient) -> None:
    missing = client.get("/books/1")
    assert missing.status_code == 404
    assert missing.json() == {"detail": "There is no such book"}
