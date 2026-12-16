from datetime import UTC, datetime
from ipaddress import IPv4Address

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.config import Settings
from app.main import create_app
from worksphere_metrics import project_metrics

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
async def client() -> AsyncClient:
    app: FastAPI = create_app(
        Settings(
            _env_file=None,
            host=IPv4Address("127.0.0.1"),
            port=8000,
            internal_secret="test-internal-secret-that-is-at-least-32-chars",
        )
    )
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            yield client


def auth() -> dict[str, str]:
    return {"Authorization": "Bearer test-internal-secret-that-is-at-least-32-chars"}


def fixture_request() -> dict[str, object]:
    return {
        "version": 1,
        "organizationId": "00000000-0000-4000-8000-000000000001",
        "projectId": "00000000-0000-4000-8000-000000000002",
        "asOf": "2027-01-15T12:00:00Z",
        "tasks": [
            {
                "status": "DONE",
                "dueOn": "2027-01-15",
                "completedAt": "2027-01-15T09:00:00Z",
                "firstInProgressAt": "2027-01-14T09:00:00Z",
                "assigneeId": "00000000-0000-4000-8000-000000000003",
            },
            {
                "status": "DONE",
                "dueOn": "2027-01-14",
                "completedAt": "2027-01-15T09:00:00Z",
                "firstInProgressAt": None,
                "assigneeId": None,
            },
            {
                "status": "IN_PROGRESS",
                "dueOn": "2027-01-14",
                "completedAt": None,
                "firstInProgressAt": "2027-01-15T09:00:00Z",
                "assigneeId": None,
            },
            {
                "status": "TODO",
                "dueOn": None,
                "completedAt": None,
                "firstInProgressAt": None,
                "assigneeId": None,
            },
        ],
    }


async def test_authentication_is_required(client: AsyncClient) -> None:
    response = await client.post("/api/v1/project-metrics", json=fixture_request())
    assert response.status_code == 401
    response = await client.post(
        "/api/v1/project-metrics",
        headers={**auth(), "Authorization": "Bearer wrong"},
        json=fixture_request(),
    )
    assert response.status_code == 401


async def test_authentication_precedes_bounded_body_parsing(
    client: AsyncClient,
) -> None:
    oversized = b" " * 2_000_001
    response = await client.post("/api/v1/project-metrics", content=oversized)
    assert response.status_code == 401
    response = await client.post(
        "/api/v1/project-metrics", headers=auth(), content=oversized
    )
    assert response.status_code == 413


async def test_missing_internal_secret_fails_closed() -> None:
    app: FastAPI = create_app(
        Settings(_env_file=None, host=IPv4Address("127.0.0.1"), port=8000)
    )
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.post(
            "/api/v1/project-metrics",
            headers={"Authorization": "Bearer " + "x" * 40},
            json=fixture_request(),
        )
    assert response.status_code == 401


async def test_metrics_http_contract_and_deterministic_values(
    client: AsyncClient,
) -> None:
    response = await client.post(
        "/api/v1/project-metrics", headers=auth(), json=fixture_request()
    )
    assert response.status_code == 200
    body = response.json()
    assert body["health"] == {
        "completionPercentage": 50.0,
        "statusDistribution": {
            "TODO": 1,
            "IN_PROGRESS": 1,
            "IN_REVIEW": 0,
            "DONE": 2,
            "BLOCKED": 0,
        },
        "overdueIncomplete": 1,
        "taskCount": 4,
        "observationDate": "2027-01-15",
    }
    assert body["workload"]["unassigned"] == {"open": 2, "overdue": 1}
    assert body["cycleTime"]["count"] == 1
    assert body["cycleTime"]["missingHistoryCount"] == 1
    assert body["cycleTime"]["meanSeconds"] == 86400
    assert body["cycleTime"]["medianSeconds"] == 86400
    assert body["delivery"]["completedCount"] == 2
    assert body["delivery"]["onTimeCount"] == 1
    assert body["delivery"]["lateCount"] == 1


async def test_openapi_documents_streamed_contract_without_changing_runtime(
    client: AsyncClient,
) -> None:
    schema = (await client.get("/openapi.json")).json()
    operation = schema["paths"]["/api/v1/project-metrics"]["post"]
    assert operation["security"] == [{"InternalBearer": []}]
    assert not any(
        p["name"].lower() == "authorization" for p in operation["parameters"]
    )
    assert (
        schema["components"]["securitySchemes"]["InternalBearer"]["scheme"] == "bearer"
    )
    body_schema = operation["requestBody"]["content"]["application/json"]["schema"]
    assert body_schema["properties"]["tasks"]["maxItems"] == 5000
    assert operation["requestBody"]["x-max-body-bytes"] == 2_000_000
    assert "X-Request-Id" in [p["name"] for p in operation["parameters"]]
    assert {"200", "401", "413", "422", "500"} <= operation["responses"].keys()
    error_schema = schema["components"]["schemas"]["SafeErrorResponse"]
    assert set(error_schema["properties"]["error"]["required"]) == {
        "code",
        "message",
        "requestId",
    }
    assert operation["responses"]["422"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/SafeErrorResponse"
    }
    assert (
        operation["responses"]["401"]["content"]["application/json"]["example"][
            "error"
        ]["code"]
        == "HTTP_ERROR"
    )
    assert (
        schema["paths"]["/ready"]["get"]["responses"]["503"]["content"][
            "application/json"
        ]["example"]["error"]["code"]
        == "NOT_READY"
    )
    assert (
        "health"
        in operation["responses"]["200"]["content"]["application/json"]["example"]
    )
    assert schema["info"]["version"] == "0.1.0"
    assert "Internal" in schema["info"]["description"]


async def test_rejects_unknown_fields_and_unsupported_version(
    client: AsyncClient,
) -> None:
    unknown = {**fixture_request(), "private": "not allowed"}
    assert (
        await client.post("/api/v1/project-metrics", headers=auth(), json=unknown)
    ).status_code == 422
    unsupported = {**fixture_request(), "version": 2}
    assert (
        await client.post("/api/v1/project-metrics", headers=auth(), json=unsupported)
    ).status_code == 422


async def test_rejects_more_than_5000_tasks(client: AsyncClient) -> None:
    too_large = fixture_request()
    too_large["tasks"] = [
        {
            "status": "TODO",
            "dueOn": None,
            "completedAt": None,
            "firstInProgressAt": None,
            "assigneeId": None,
        }
    ] * 5001
    assert (
        await client.post("/api/v1/project-metrics", headers=auth(), json=too_large)
    ).status_code == 422


def test_empty_dataset_and_missing_history() -> None:
    as_of = datetime(2027, 1, 15, tzinfo=UTC)
    computed = datetime(2027, 1, 15, 12, tzinfo=UTC)
    result = project_metrics(
        organization_id="00000000-0000-4000-8000-000000000001",
        project_id="00000000-0000-4000-8000-000000000002",
        as_of=as_of,
        computed_at=computed,
        tasks=[],
    )
    assert result["health"]["completionPercentage"] is None
    assert result["delivery"]["onTimeRate"] is None
    assert result["cycleTime"]["meanSeconds"] is None
