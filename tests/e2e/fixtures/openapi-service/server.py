"""fx-echo: stdlib HTTP server. POST /echo {"text": str} -> {"text","length"}. Binds 127.0.0.1 only."""
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/echo": self.send_error(404); return
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get("content-length", 0)), 65536)))
            t = body["text"]; assert isinstance(t, str) and len(t) <= 1000
        except Exception:
            self.send_error(400); return
        out = json.dumps({"text": t, "length": len(t)}).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass
if __name__ == "__main__":
    HTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 0), H).serve_forever()
