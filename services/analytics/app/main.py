from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from importlib.metadata import version

import uvicorn
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.openapi.utils import get_openapi
from pydantic import ValidationError
from starlette.exceptions import HTTPException

from app.api.routes.analytics import router as analytics_router
from app.api.routes.health import router as health_router
from app.config import Settings
from app.http import http_error, request_id_middleware, validation_error

SERVICE_NAME = "WorkSphere Analytics"


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    app.state.ready = True
    try:
        yield
    finally:
        app.state.ready = False


def create_app(settings: Settings | None = None) -> FastAPI:
    configuration = settings if settings is not None else Settings()
    app = FastAPI(
        title=SERVICE_NAME,
        version=version("worksphere-analytics"),
        description=(
            "Internal, service-to-service analytics API. Keep this service on "
            "the private infrastructure network; Swagger and OpenAPI are "
            "intended for internal engineering use."
        ),
        lifespan=lifespan,
    )
    app.state.settings = configuration
    app.state.ready = False
    app.middleware("http")(request_id_middleware)
    app.add_exception_handler(HTTPException, http_error)
    app.add_exception_handler(RequestValidationError, validation_error)
    app.include_router(health_router)
    app.include_router(analytics_router)

    def custom_openapi() -> dict:
        if app.openapi_schema:
            return app.openapi_schema
        schema = get_openapi(
            title=app.title,
            version=app.version,
            description=app.description,
            routes=app.routes,
        )
        components = schema.setdefault("components", {})
        components.setdefault("securitySchemes", {})["InternalBearer"] = {
            "type": "http",
            "scheme": "bearer",
            "bearerFormat": "Internal service token",
            "description": "Credential supplied through ANALYTICS_INTERNAL_SECRET. Never include its value in documentation or collections.",
        }
        from app.api.routes.analytics import MetricsRequest

        definitions = MetricsRequest.model_json_schema().get("$defs", {})
        components.setdefault("schemas", {}).update(definitions)
        components.setdefault("schemas", {})["SafeErrorResponse"] = {
            "type": "object",
            "required": ["error"],
            "properties": {
                "error": {
                    "type": "object",
                    "required": ["code", "message", "requestId"],
                    "properties": {
                        "code": {"type": "string"},
                        "message": {"type": "string"},
                        "requestId": {"type": "string"},
                    },
                    "additionalProperties": False,
                }
            },
            "additionalProperties": False,
        }
        for path_item in schema["paths"].values():
            for operation in path_item.values():
                if not isinstance(operation, dict) or "responses" not in operation:
                    continue
                parameters = operation.setdefault("parameters", [])
                if not any(
                    parameter.get("name") == "X-Request-Id" for parameter in parameters
                ):
                    parameters.append(
                        {
                            "name": "X-Request-Id",
                            "in": "header",
                            "required": False,
                            "description": "Optional correlation ID (1–64 safe characters). Invalid or repeated values are replaced and returned in the response header.",
                            "schema": {
                                "type": "string",
                                "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
                                "maxLength": 64,
                            },
                        }
                    )
                for status, response in operation["responses"].items():
                    response.setdefault("headers", {})["X-Request-Id"] = {
                        "description": "Correlation ID returned for this request.",
                        "schema": {"type": "string"},
                    }
                    if status in {"401", "404", "405", "413", "422", "500", "503"}:
                        error_code, error_message = {
                            "401": ("HTTP_ERROR", "Request failed."),
                            "404": ("NOT_FOUND", "Route not found."),
                            "405": ("METHOD_NOT_ALLOWED", "Method not allowed."),
                            "413": ("HTTP_ERROR", "Request failed."),
                            "422": ("INVALID_REQUEST", "Request validation failed."),
                            "500": ("INTERNAL_ERROR", "An unexpected error occurred."),
                            "503": ("NOT_READY", "Analytics is not ready."),
                        }[status]
                        response["content"] = {
                            "application/json": {
                                "schema": {
                                    "$ref": "#/components/schemas/SafeErrorResponse"
                                },
                                "example": {
                                    "error": {
                                        "code": error_code,
                                        "message": error_message,
                                        "requestId": "request-123",
                                    }
                                },
                            }
                        }
        app.openapi_schema = schema
        return schema

    app.openapi = custom_openapi

    @app.get("/api/v1", tags=["Service information"])
    async def identify() -> dict[str, str]:
        """Identify the service and its HTTP API version."""
        return {"name": SERVICE_NAME, "version": "v1"}

    return app


def main() -> None:
    try:
        settings = Settings()
    except ValidationError as exc:
        fields = ", ".join(
            f"ANALYTICS_{issue['loc'][0].upper()}"
            for issue in exc.errors(include_input=False)
        )
        raise SystemExit(
            f"Invalid analytics environment variables ({fields})."
        ) from None

    uvicorn.run(
        create_app(settings),
        host=str(settings.host),
        port=settings.port,
        access_log=False,
    )


if __name__ == "__main__":
    main()
