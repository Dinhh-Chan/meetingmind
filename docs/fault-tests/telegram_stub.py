"""Máy chủ Telegram giả cho thử nghiệm: trả lời như Bot API, không gửi tin thật.

Chỉ dùng khi chạy thử nghiệm lỗi (docker-compose.test.yml). Mỗi tin nhận được in ra
log để đếm số lần integration-service gửi (kiểm tra không gửi trùng).
"""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

COUNT = {"sendMessage": 0}


class Handler(BaseHTTPRequestHandler):
    def _reply(self, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.endswith("/getUpdates"):
            return self._reply({"ok": True, "result": [{"update_id": 1, "message": {"chat": {"id": 1}}}]})
        if self.path == "/stats":
            return self._reply(COUNT)
        return self._reply({"ok": True, "result": {}})

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        if self.path.endswith("/sendMessage"):
            COUNT["sendMessage"] += 1
            print(f"sendMessage #{COUNT['sendMessage']}", flush=True)
            return self._reply({"ok": True, "result": {"message_id": COUNT["sendMessage"]}})
        return self._reply({"ok": True, "result": {}})

    def log_message(self, *args) -> None:
        return


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8081), Handler).serve_forever()
