"""Every path but /health needs `Authorization: Bearer $V0_KEY` (vLLM's own --api-key leaves the paths outside /v1 open)."""
import hmac
import os


class KeyGuard:
    def __init__(self, app):
        self.app, self.want = app, b"Bearer " + os.environ["V0_KEY"].encode()

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket") and scope["path"] != "/health":
            got = next((v for k, v in scope["headers"] if k == b"authorization"), b"")
            if not hmac.compare_digest(got, self.want):
                if scope["type"] == "http":
                    await send({"type": "http.response.start", "status": 401, "headers": [(b"content-type", b"text/plain")]})
                    await send({"type": "http.response.body", "body": b"unauthorized\n"})
                else:
                    await send({"type": "websocket.close", "code": 1008})
                return
        await self.app(scope, receive, send)
