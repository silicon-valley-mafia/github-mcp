# Stand-in for the runner server in vpc-probe.yml: answers on 127.0.0.1:8090 with what it received (Host header,
# path, body length). Never echoes header values other than Host.
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class H(BaseHTTPRequestHandler):
    def _reply(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        body = json.dumps({"host": self.headers.get("host"), "path": self.path, "method": self.command,
                           "received": n, "probe_header": self.headers.get("x-probe")}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = _reply
    do_POST = _reply

    def log_message(self, *a):
        pass


ThreadingHTTPServer(("127.0.0.1", 8090), H).serve_forever()
