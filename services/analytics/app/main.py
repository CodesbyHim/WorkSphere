from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from importlib.metadata import version

import uvicorn
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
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
        title=SERVICE_NAME, version=version("worksphere-analytics"), lifespan=lifespan
    )
    app.state.settings = configuration
    app.state.ready = False
    app.middleware("http")(request_id_middleware)
    app.add_exception_handler(HTTPException, http_error)
    app.add_exception_handler(RequestValidationError, validation_error)
    app.include_router(health_router)
    app.include_router(analytics_router)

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
