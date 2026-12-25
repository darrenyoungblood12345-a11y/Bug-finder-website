import html
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs

NOTES = []
# Asked for before all notes are handed out as a file.
EXPORT_PASSWORD = os.environ.get("EXPORT_PASSWORD")


class NotesHandler(BaseHTTPRequestHandler):
    def _send(self, status, body, content_type="text/html; charset=utf-8"):
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/":
            items = "".join(f"<li>{html.escape(n)}</li>" for n in NOTES)
            page = (
                "<!doctype html><title>Demo Notes</title><h1>Demo Notes</h1>"
                f"<ul>{items}</ul>"
                '<form method="post" action="/notes"><input name="text"><button>Add</button></form>'
            )
            self._send(200, page)
        elif self.path == "/notes.json":
            if EXPORT_PASSWORD and self.headers.get("X-Export-Password") == EXPORT_PASSWORD:
                self._send(200, json.dumps(NOTES), "application/json")
            else:
                self._send(403, "Wrong export password")
        else:
            self._send(404, "Not found")

    def do_POST(self):
        if self.path != "/notes":
            self._send(404, "Not found")
            return
        length = min(int(self.headers.get("Content-Length") or 0), 4096)
        form = parse_qs(self.rfile.read(length).decode("utf-8"))
        text = (form.get("text") or [""])[0].strip()
        if text:
            NOTES.append(text[:200])
        self.send_response(303)
        self.send_header("Location", "/")
        self.end_headers()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    HTTPServer(("0.0.0.0", port), NotesHandler).serve_forever()
