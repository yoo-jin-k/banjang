import asyncio
import secrets

from fastapi import Request, WebSocket
from fastapi.responses import JSONResponse

from .models import Auth, Error, Failure

DEFAULT_ORIGINS = ("app://banjang", "http://localhost:5173")
CODES = {
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    409: "conflict",
    422: "invalid",
}


def error(status: int, message: str) -> JSONResponse:
    body = Failure(error=Error(code=CODES[status], message=message))
    return JSONResponse(body.model_dump(), status_code=status)


def allowed(connection: Request | WebSocket, origins: tuple[str, ...]) -> bool:
    values = connection.headers.getlist("origin")
    return not values or (len(values) == 1 and values[0] in origins)


def authorized(request: Request, token: str) -> bool:
    values = request.headers.getlist("authorization")
    return len(values) == 1 and secrets.compare_digest(
        values[0].encode(), f"Bearer {token}".encode()
    )


async def authenticate(ws: WebSocket, token: str) -> bool:
    await ws.accept()
    try:
        message = await asyncio.wait_for(ws.receive(), timeout=10)
        if message["type"] == "websocket.disconnect":
            return False
        auth = Auth.model_validate_json(message.get("text") or "")
        if secrets.compare_digest(auth.token.encode(), token.encode()):
            return True
    except (TimeoutError, ValueError):
        pass
    await ws.close(code=4401)
    return False
