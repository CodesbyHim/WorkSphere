from datetime import UTC, date, datetime, time
from hmac import compare_digest
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import (
    UUID4,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
)

from worksphere_metrics import project_metrics

router = APIRouter(tags=["Project analytics"])

MAX_TASKS = 5_000
MAX_BODY_BYTES = 2_000_000


class TaskFact(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE", "BLOCKED"]
    dueOn: date | None = None
    completedAt: datetime | None = None
    firstInProgressAt: datetime | None = None
    assigneeId: UUID4 | None = None

    @field_validator("completedAt", "firstInProgressAt")
    @classmethod
    def require_utc_timestamp(cls, value: datetime | None) -> datetime | None:
        if value is not None and (
            value.tzinfo is None or value.utcoffset() != UTC.utcoffset(value)
        ):
            raise ValueError("Timestamps must be UTC-aware")
        return value


class MetricsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: Literal[1]
    organizationId: UUID4
    projectId: UUID4
    asOf: datetime
    tasks: list[TaskFact] = Field(max_length=MAX_TASKS)

    @field_validator("asOf")
    @classmethod
    def require_utc_observation(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() != UTC.utcoffset(value):
            raise ValueError("Observation timestamp must be UTC-aware")
        return value


class StatusDistribution(BaseModel):
    TODO: int
    IN_PROGRESS: int
    IN_REVIEW: int
    DONE: int
    BLOCKED: int


class WorkloadItem(BaseModel):
    assigneeId: UUID4
    open: int
    overdue: int


class WorkloadBucket(BaseModel):
    open: int
    overdue: int


class HealthMetrics(BaseModel):
    completionPercentage: float | None
    statusDistribution: StatusDistribution
    overdueIncomplete: int
    taskCount: int
    observationDate: date


class WorkloadMetrics(BaseModel):
    byAssignee: list[WorkloadItem]
    unassigned: WorkloadBucket


class CycleTimeMetrics(BaseModel):
    count: int
    missingHistoryCount: int
    meanSeconds: float | None
    medianSeconds: float | None
    unit: Literal["seconds"]


class DeliveryPeriod(BaseModel):
    asOf: datetime


class DeliveryMetrics(BaseModel):
    completedCount: int
    onTimeCount: int
    lateCount: int
    withoutDueDateCount: int
    onTimeRate: float | None
    lateRate: float | None
    observationPeriod: DeliveryPeriod


class MetricsResponse(BaseModel):
    version: Literal[1]
    organizationId: UUID4
    projectId: UUID4
    asOf: datetime
    computedAt: datetime
    health: HealthMetrics
    workload: WorkloadMetrics
    cycleTime: CycleTimeMetrics
    delivery: DeliveryMetrics


@router.post(
    "/api/v1/project-metrics",
    response_model=MetricsResponse,
    openapi_extra={
        "security": [{"InternalBearer": []}],
        "requestBody": {
            "required": True,
            "content": {
                "application/json": {
                    "schema": MetricsRequest.model_json_schema(
                        ref_template="#/components/schemas/{model}"
                    ),
                    "examples": {
                        "snapshot": {
                            "summary": "Synthetic project snapshot",
                            "value": {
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
                                    }
                                ],
                            },
                        }
                    },
                }
            },
            "x-max-body-bytes": MAX_BODY_BYTES,
        },
        "parameters": [
            {
                "name": "X-Request-Id",
                "in": "header",
                "required": False,
                "description": "Optional correlation ID (1–64 safe characters); invalid or repeated values are replaced. The accepted ID is returned in the response header and safe error body.",
                "schema": {
                    "type": "string",
                    "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
                    "maxLength": 64,
                },
            }
        ],
        "responses": {
            "200": {
                "description": "Derived project metrics",
                "content": {
                    "application/json": {
                        "example": {
                            "version": 1,
                            "organizationId": "00000000-0000-4000-8000-000000000001",
                            "projectId": "00000000-0000-4000-8000-000000000002",
                            "asOf": "2027-01-15T12:00:00Z",
                            "computedAt": "2027-01-15T12:00:01Z",
                            "health": {
                                "completionPercentage": 100.0,
                                "statusDistribution": {
                                    "TODO": 0,
                                    "IN_PROGRESS": 0,
                                    "IN_REVIEW": 0,
                                    "DONE": 1,
                                    "BLOCKED": 0,
                                },
                                "overdueIncomplete": 0,
                                "taskCount": 1,
                                "observationDate": "2027-01-15",
                            },
                            "workload": {
                                "byAssignee": [
                                    {
                                        "assigneeId": "00000000-0000-4000-8000-000000000003",
                                        "open": 0,
                                        "overdue": 0,
                                    }
                                ],
                                "unassigned": {"open": 0, "overdue": 0},
                            },
                            "cycleTime": {
                                "count": 1,
                                "missingHistoryCount": 0,
                                "meanSeconds": 86400.0,
                                "medianSeconds": 86400.0,
                                "unit": "seconds",
                            },
                            "delivery": {
                                "completedCount": 1,
                                "onTimeCount": 1,
                                "lateCount": 0,
                                "withoutDueDateCount": 0,
                                "onTimeRate": 1.0,
                                "lateRate": 0.0,
                                "observationPeriod": {"asOf": "2027-01-15T12:00:00Z"},
                            },
                        }
                    }
                },
            },
            "401": {"description": "Missing or invalid internal bearer credential"},
            "413": {"description": "Request body exceeds 2,000,000 bytes"},
            "422": {
                "description": "Invalid JSON or request contract; maximum 5,000 tasks"
            },
            "500": {"description": "Safe internal processing error"},
        },
    },
)
async def project_metrics_endpoint(
    request: Request,
) -> JSONResponse:
    secret = request.app.state.settings.internal_secret
    scheme, separator, supplied = request.headers.get("authorization", "").partition(
        " "
    )
    if not secret or scheme.lower() != "bearer" or not separator or not supplied:
        raise HTTPException(status_code=401)
    if not compare_digest(supplied.strip().encode("utf-8"), secret.encode("utf-8")):
        raise HTTPException(status_code=401)
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(status_code=413)
        body.extend(chunk)
    try:
        parsed_body = MetricsRequest.model_validate_json(body)
    except ValidationError:
        raise HTTPException(status_code=422) from None
    body = parsed_body
    as_of = body.asOf
    result = project_metrics(
        organization_id=str(body.organizationId),
        project_id=str(body.projectId),
        as_of=as_of,
        tasks=[
            {
                "status": task.status,
                "dueOn": datetime.combine(task.dueOn, time.min, tzinfo=UTC)
                if task.dueOn
                else None,
                "completedAt": task.completedAt,
                "firstInProgressAt": task.firstInProgressAt,
                "assigneeId": str(task.assigneeId) if task.assigneeId else None,
            }
            for task in body.tasks
        ],
        computed_at=datetime.now(UTC),
    )
    response = JSONResponse(result)
    if len(response.body) > MAX_BODY_BYTES:
        raise HTTPException(status_code=500)
    return response
