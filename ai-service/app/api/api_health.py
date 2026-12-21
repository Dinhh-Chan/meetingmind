"""GET /health: ai-service còn phục vụ được không (Docker, gateway, giám sát).

200 khi đọc được database (schema ai: hội thoại hỏi đáp, chỉ mục tri thức),
503 khi không. Mô hình AI nạp lười nên không kiểm tra ở đây.
"""

import time

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from fastapi_sqlalchemy import db
from sqlalchemy import text

router = APIRouter()


@router.get("/health", tags=["health"], summary="Kiểm tra sức khoẻ ai-service")
def health() -> JSONResponse:
    started = time.monotonic()
    try:
        db.session.execute(text("SELECT 1"))
        database = True
    except Exception:  # noqa: BLE001 - mọi lỗi kết nối đều là "chưa sẵn sàng"
        database = False
    return JSONResponse(
        status_code=200 if database else 503,
        content={
            "service": "ai-service",
            "status": "ok" if database else "degraded",
            "checks": {"database": database},
            "ms": round((time.monotonic() - started) * 1000),
        },
    )
