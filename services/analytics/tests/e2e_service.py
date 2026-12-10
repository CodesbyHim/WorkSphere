import os
import sys
from pathlib import Path

import uvicorn
from fastapi import Request
from fastapi.responses import JSONResponse

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import Settings
from app.main import create_app

app = create_app(
    Settings(
        _env_file=None,
        host="127.0.0.1",
        port=8000,
        internal_secret=os.environ.get("ANALYTICS_INTERNAL_SECRET", ""),
    )
)
failed_once = False


@app.get("/__test__/failure-consumed")
async def failure_consumed() -> dict[str, bool]:
    return {"consumed": failed_once}


@app.middleware("http")
async def fail_first_computation(request: Request, call_next):
    global failed_once
    if request.url.path == "/api/v1/project-metrics" and not failed_once:
        failed_once = True
        return JSONResponse(
            status_code=503, content={"error": "synthetic controlled failure"}
        )
    return await call_next(request)


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000, access_log=False)
