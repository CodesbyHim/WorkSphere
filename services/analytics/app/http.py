import re
from collections.abc import Awaitable, Callable, Mapping
from uuid import uuid4

from fastapi import Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

_VALID_REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_HTTP_ERRORS = {
    404: ("NOT_FOUND", "Route not found."),
    405: ("METHOD_NOT_ALLOWED", "Method not allowed."),
    500: ("INTERNAL_ERROR", "An unexpected error occurred."),
    503: ("NOT_READY", "Analytics is not ready."),
}


def _error_response(
    request: Request,
    status_code: int,
    code: str,
    message: str,
    headers: Mapping[str, str] | None = None,
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "error": {
                "code": code,
                "message": message,
                "requestId": request.state.request_id,
            }
        },
        headers=headers,
    )


async def http_error(request: Request, exc: HTTPException) -> JSONResponse:
    code, message = _HTTP_ERRORS.get(exc.status_code, ("HTTP_ERROR", "Request failed."))
    return _error_response(request, exc.status_code, code, message, exc.headers)


async def validation_error(
    request: Request, _exc: RequestValidationError
) -> JSONResponse:
    return _error_response(
        request, 422, "INVALID_REQUEST", "Request validation failed."
    )


async def request_id_middleware(
    request: Request, call_next: Callable[[Request], Awaitable[Response]]
) -> Response:
    incoming_ids = request.headers.getlist("X-Request-Id")
    request_id = (
        incoming_ids[0]
        if len(incoming_ids) == 1 and _VALID_REQUEST_ID.fullmatch(incoming_ids[0])
        else str(uuid4())
    )
    request.state.request_id = request_id

    try:
        response = await call_next(request)
    except Exception:
        response = _error_response(request, 500, *_HTTP_ERRORS[500])

    response.headers["X-Request-Id"] = request_id
    return response
