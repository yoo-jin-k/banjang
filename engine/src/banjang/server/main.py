import secrets
from pathlib import Path

import uvicorn

from .app import create_app
from .models import Ready


def serve(db: Path, port: int = 0) -> None:
    token = secrets.token_urlsafe(32)

    class LocalServer(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets=sockets)
            if self.started:
                bound_port = self.servers[0].sockets[0].getsockname()[1]
                ready = Ready(type="ready", port=bound_port, token=token)
                print(ready.model_dump_json(), flush=True)

    config = uvicorn.Config(
        create_app(db, token),
        host="127.0.0.1",
        port=port,
        access_log=False,
        proxy_headers=False,
    )
    LocalServer(config).run()
