#!/bin/bash
set -e

mkdir -p /opt /tmp/internal-callback

cat > /opt/callback-server.py <<'PYEOF'
from http.server import BaseHTTPRequestHandler, HTTPServer
import os, json, socket
from datetime import datetime

LOG_DIR = "/tmp/internal-callback"
os.makedirs(LOG_DIR, exist_ok=True)


class DualStackHTTPServer(HTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(n)
        ts = datetime.utcnow().strftime("%Y%m%d_%H%M%S_%f")
        path = os.path.join(LOG_DIR, f"{ts}.json")
        with open(path, "wb") as f:
            f.write(body)
        resp = json.dumps({"saved": path, "size": len(body)}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.end_headers()
        self.wfile.write(b"callback ok\n")

    def log_message(self, fmt, *args):
        print(fmt % args)


if __name__ == "__main__":
    DualStackHTTPServer(("::", 8080), Handler).serve_forever()
PYEOF

cat > /etc/systemd/system/callback.service <<'UNITEOF'
[Unit]
Description=Internal callback HTTP server (sandbox stub for Tomcat ROOT.war)
After=network.target

[Service]
ExecStart=/usr/bin/python3 /opt/callback-server.py
Restart=always
User=root
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNITEOF

systemctl daemon-reload
systemctl enable --now callback.service
echo "validation ok" > /tmp/ready
