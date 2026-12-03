from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.middleware.auth import BearerAuthMiddleware


def make_client(token: str) -> TestClient:
    app = FastAPI()
    app.add_middleware(BearerAuthMiddleware, token=token)

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/v1/ping")
    def ping() -> dict[str, str]:
        return {"status": "ok"}

    return TestClient(app)


def test_health_is_exempt() -> None:
    with make_client("secret") as client:
        response = client.get("/health")
        assert response.status_code == 200
        assert response.json() == {"status": "ok"}


def test_missing_token_is_rejected() -> None:
    with make_client("secret") as client:
        response = client.get("/v1/ping")
        assert response.status_code == 401
        assert response.json()["error"]["code"] == "unauthorized"


def test_wrong_token_is_rejected() -> None:
    with make_client("secret") as client:
        response = client.get("/v1/ping", headers={"Authorization": "Bearer nope"})
        assert response.status_code == 401


def test_bearer_token_is_accepted() -> None:
    with make_client("secret") as client:
        response = client.get("/v1/ping", headers={"Authorization": "Bearer secret"})
        assert response.status_code == 200


def test_dev_mode_without_token_allows_requests() -> None:
    with make_client("") as client:
        response = client.get("/v1/ping")
        assert response.status_code == 200
