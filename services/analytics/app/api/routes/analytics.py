from datetime import UTC, date, datetime, time
from hmac import compare_digest
from typing import Literal

from fastapi import APIRouter, Header, HTTPException, Request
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


@router.post("/api/v1/project-metrics")
async def project_metrics_endpoint(
    request: Request,
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    secret = request.app.state.settings.internal_secret
    scheme, separator, supplied = (authorization or "").partition(" ")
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
