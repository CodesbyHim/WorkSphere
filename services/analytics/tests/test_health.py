import json
import subprocess
import sys
from collections.abc import AsyncIterator
from ipaddress import IPv4Address
from pathlib import Path
from uuid import UUID

import pytest
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient

from app.config import Settings
from app.main import create_app

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
def app() -> FastAPI:
    return create_app(
        Settings(_env_file=None, host=IPv4Address("127.0.0.1"), port=8000)
    )


@pytest.fixture
async def client(app: FastAPI) -> AsyncIterator[AsyncClient]:
    async with (
        app.router.lifespan_context(app),
        AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client,
    ):
        yield client


async def test_health_generates_a_request_id(client: AsyncClient) -> None:
    response = await client.get("/health")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    assert UUID(response.headers["X-Request-Id"]).version == 4
    assert response.headers["Cache-Control"] == "no-store"


async def test_ready_reports_only_the_application_lifecycle(
    client: AsyncClient,
) -> None:
    response = await client.get("/ready")

    assert response.status_code == 200
    assert response.json() == {"status": "ready"}
    assert response.headers["Cache-Control"] == "no-store"


async def test_readiness_before_and_after_lifespan(app: FastAPI) -> None:
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        before = await client.get("/ready")
        async with app.router.lifespan_context(app):
            assert (await client.get("/ready")).status_code == 200
        after = await client.get("/ready")

    for response in (before, after):
        assert response.status_code == 503
        assert response.json() == {
            "error": {
                "code": "NOT_READY",
                "message": "Analytics is not ready.",
                "requestId": response.headers["X-Request-Id"],
            }
        }
        assert response.headers["Cache-Control"] == "no-store"


async def test_version(client: AsyncClient) -> None:
    response = await client.get("/api/v1")

    assert response.status_code == 200
    assert response.json() == {"name": "WorkSphere Analytics", "version": "v1"}


async def test_unknown_route_preserves_request_id(client: AsyncClient) -> None:
    response = await client.get("/missing", headers={"X-Request-Id": "upstream-01"})

    assert response.status_code == 404
    assert response.headers["X-Request-Id"] == "upstream-01"
    assert response.json() == {
        "error": {
            "code": "NOT_FOUND",
            "message": "Route not found.",
            "requestId": "upstream-01",
        }
    }


async def test_request_logs_are_structured_and_exclude_payloads(
    client: AsyncClient, capsys: pytest.CaptureFixture[str]
) -> None:
    response = await client.get(
        "/missing", headers={"X-Request-Id": "safe-correlation"}
    )

    assert response.status_code == 404
    entry = json.loads(capsys.readouterr().out)
    assert entry["service"] == "analytics"
    assert entry["component"] == "http"
    assert entry["event"] == "http.request"
    assert entry["requestId"] == "safe-correlation"
    assert entry["outcome"] == "failure"
    assert entry["metric"] == "http_requests_total"
    assert entry["status"] == 404
    assert isinstance(entry["durationMs"], float)
    assert "synthetic-private-value" not in json.dumps(entry)


@pytest.mark.parametrize("request_id", ["invalid id", "a" * 65])
async def test_replaces_invalid_request_id(
    client: AsyncClient, request_id: str
) -> None:
    response = await client.get("/health", headers={"X-Request-Id": request_id})

    assert UUID(response.headers["X-Request-Id"]).version == 4


async def test_replaces_duplicate_request_ids(client: AsyncClient) -> None:
    response = await client.get(
        "/health", headers=[("X-Request-Id", "a"), ("X-Request-Id", "b")]
    )

    assert UUID(response.headers["X-Request-Id"]).version == 4


async def test_method_not_allowed_preserves_allow_header(client: AsyncClient) -> None:
    response = await client.post("/health")

    assert response.status_code == 405
    assert "GET" in response.headers["Allow"]
    assert response.json()["error"]["code"] == "METHOD_NOT_ALLOWED"


@pytest.mark.parametrize("explicit_http_error", [False, True])
async def test_sanitizes_unexpected_and_http_errors(
    app: FastAPI, client: AsyncClient, explicit_http_error: bool
) -> None:
    @app.get("/failure")
    async def fail() -> None:
        if explicit_http_error:
            raise HTTPException(status_code=500, detail="synthetic private value")
        raise RuntimeError("synthetic private value")

    response = await client.get("/failure", headers={"X-Request-Id": "failure-01"})

    assert response.status_code == 500
    assert response.headers["X-Request-Id"] == "failure-01"
    assert response.json() == {
        "error": {
            "code": "INTERNAL_ERROR",
            "message": "An unexpected error occurred.",
            "requestId": "failure-01",
        }
    }


async def test_validation_error_does_not_echo_input(
    app: FastAPI, client: AsyncClient
) -> None:
    @app.get("/test-validation")
    async def validate(count: int) -> dict[str, int]:
        return {"count": count}

    response = await client.get(
        "/test-validation", params={"count": "synthetic-private-value"}
    )

    assert response.status_code == 422
    assert response.json() == {
        "error": {
            "code": "INVALID_REQUEST",
            "message": "Request validation failed.",
            "requestId": response.headers["X-Request-Id"],
        }
    }


async def test_openapi_and_swagger(client: AsyncClient) -> None:
    schema = await client.get("/openapi.json")
    swagger = await client.get("/docs")

    assert schema.status_code == 200
    assert schema.json()["info"]["title"] == "WorkSphere Analytics"
    assert schema.json()["info"]["version"] == "0.1.0"
    assert "private infrastructure network" in schema.json()["info"]["description"]
    assert {"/health", "/ready", "/api/v1"} <= schema.json()["paths"].keys()
    assert swagger.status_code == 200
    assert "Swagger UI" in swagger.text
    assert "/openapi.json" in swagger.text


def test_metrics_import_without_fastapi() -> None:
    service = Path(__file__).resolve().parents[1]
    script = """
import importlib.util
import sys
sys.path.insert(0, sys.argv[1])
assert importlib.util.find_spec("fastapi") is None
import worksphere_metrics
assert "fastapi" not in sys.modules
"""
    subprocess.run([sys.executable, "-I", "-S", "-c", script, str(service)], check=True)
