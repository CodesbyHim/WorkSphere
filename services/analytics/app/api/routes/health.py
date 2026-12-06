from fastapi import APIRouter, HTTPException, Request, Response

router = APIRouter(tags=["Service health"])


@router.get("/health")
async def health(response: Response) -> dict[str, str]:
    """Report process liveness."""
    response.headers["Cache-Control"] = "no-store"
    return {"status": "ok"}


@router.get("/ready", responses={503: {"description": "Analytics is not ready"}})
async def ready(request: Request, response: Response) -> dict[str, str]:
    """Report readiness for the current application lifecycle."""
    if not request.app.state.ready:
        raise HTTPException(status_code=503, headers={"Cache-Control": "no-store"})

    response.headers["Cache-Control"] = "no-store"
    return {"status": "ready"}
