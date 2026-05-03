#!/bin/bash
# user-data version: v4 (cwagent dualstack logs endpoint via EOIGW)
set -e

dnf install -y amazon-cloudwatch-agent awscli

mkdir -p /opt /tmp/internal-callback
touch /var/log/crawler-web.log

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

cat > /opt/web-trigger-server.py <<'PYEOF'
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import socket
import subprocess
import uuid
from datetime import datetime, timezone


class DualStackHTTPServer(HTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


def emit(payload):
    print(json.dumps(payload, ensure_ascii=True), flush=True)


def run_aws(args):
    proc = subprocess.run(
        ["/usr/bin/aws", "--region", os.environ["AWS_REGION"], *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


def lookup_task_definition():
    return run_aws(
        [
            "ecs",
            "list-task-definitions",
            "--family-prefix",
            os.environ["TASK_FAMILY"],
            "--sort",
            "DESC",
            "--max-items",
            "1",
            "--query",
            "taskDefinitionArns[0]",
            "--output",
            "text",
        ]
    )


def lookup_public_subnet():
    return run_aws(
        [
            "ec2",
            "describe-subnets",
            "--filters",
            f"Name=tag:Name,Values={os.environ['PUBLIC_SUBNET_NAME']}",
            "--query",
            "Subnets[0].SubnetId",
            "--output",
            "text",
        ]
    )


def lookup_fargate_sg():
    return run_aws(
        [
            "ec2",
            "describe-security-groups",
            "--filters",
            f"Name=group-name,Values={os.environ['FARGATE_SG_NAME']}",
            "--query",
            "SecurityGroups[0].GroupId",
            "--output",
            "text",
        ]
    )


def build_overrides(job_id, requested_by, target_url):
    return json.dumps(
        {
            "containerOverrides": [
                {
                    "name": "crawler",
                    "environment": [
                        {"name": "JOB_ID", "value": job_id},
                        {"name": "JOB_TYPE", "value": os.environ["JOB_TYPE"]},
                        {"name": "TRIGGER_TYPE", "value": "manual"},
                        {"name": "TARGET_URL", "value": target_url},
                        {
                            "name": "JOB_TIMEOUT_SECONDS",
                            "value": os.environ["JOB_TIMEOUT_SECONDS"],
                        },
                        {"name": "REQUESTED_BY", "value": requested_by},
                    ],
                }
            ]
        }
    )


def run_task(job_id, requested_by, target_url):
    task_definition = lookup_task_definition()
    subnet_id = lookup_public_subnet()
    security_group_id = lookup_fargate_sg()
    network_configuration = json.dumps(
        {
            "awsvpcConfiguration": {
                "subnets": [subnet_id],
                "securityGroups": [security_group_id],
                "assignPublicIp": "ENABLED",
            }
        }
    )
    overrides = build_overrides(job_id, requested_by, target_url)

    result = run_aws(
        [
            "ecs",
            "run-task",
            "--cluster",
            os.environ["CLUSTER_NAME"],
            "--launch-type",
            "FARGATE",
            "--task-definition",
            task_definition,
            "--network-configuration",
            network_configuration,
            "--overrides",
            overrides,
        ]
    )
    parsed = json.loads(result)
    failures = parsed.get("failures", [])
    if failures:
        raise RuntimeError(json.dumps(failures))
    return parsed["tasks"][0]["taskArn"]


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/crawl":
            self.send_response(404)
            self.end_headers()
            return

        length = int(self.headers.get("Content-Length", "0"))
        raw_body = self.rfile.read(length) if length else b"{}"
        payload = json.loads(raw_body or b"{}")

        requested_by = self.headers.get("X-Requested-By", "unknown")
        target_url = payload.get("targetUrl", os.environ["TARGET_URL"])
        job_id = payload.get("jobId", str(uuid.uuid4()))
        submitted_at = datetime.now(timezone.utc).isoformat()

        try:
            task_arn = run_task(job_id, requested_by, target_url)
            response = {
                "jobId": job_id,
                "jobType": os.environ["JOB_TYPE"],
                "triggerType": "manual",
                "requestedBy": requested_by,
                "targetUrl": target_url,
                "taskArn": task_arn,
                "submittedAt": submitted_at,
                "status": "submitted",
            }
            emit({"event": "manual_trigger_submitted", **response})
            body = json.dumps(response).encode()
            self.send_response(202)
        except Exception as exc:
            response = {
                "jobId": job_id,
                "jobType": os.environ["JOB_TYPE"],
                "triggerType": "manual",
                "requestedBy": requested_by,
                "targetUrl": target_url,
                "submittedAt": submitted_at,
                "status": "failed",
                "errorMessage": str(exc),
            }
            emit({"event": "manual_trigger_failed", **response})
            body = json.dumps(response).encode()
            self.send_response(500)

        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            self.send_response(404)
            self.end_headers()
            return
        body = json.dumps({"status": "ok"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        emit({"event": "http_access", "message": fmt % args})


if __name__ == "__main__":
    port = int(os.environ["WEB_TRIGGER_PORT"])
    DualStackHTTPServer(("::", port), Handler).serve_forever()
PYEOF

cat > /etc/crawler-web.env <<'ENVEOF'
AWS_REGION=__AWS_REGION__
WEB_TRIGGER_PORT=__WEB_TRIGGER_PORT__
CLUSTER_NAME=__CLUSTER_NAME__
TASK_FAMILY=__TASK_FAMILY__
PUBLIC_SUBNET_NAME=__PUBLIC_SUBNET_NAME__
FARGATE_SG_NAME=__FARGATE_SG_NAME__
TARGET_URL=__TARGET_URL__
JOB_TYPE=__JOB_TYPE__
JOB_TIMEOUT_SECONDS=__JOB_TIMEOUT_SECONDS__
AWS_USE_DUALSTACK_ENDPOINT=true
ENVEOF

cat > /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json <<'CWEOF'
{
  "logs": {
    "endpoint_override": "https://logs.__AWS_REGION__.api.aws",
    "logs_collected": {
      "files": {
        "collect_list": [
          {
            "file_path": "/var/log/crawler-web.log",
            "log_group_name": "__WEB_TRIGGER_LOG_GROUP__",
            "log_stream_name": "{instance_id}/crawler-web",
            "timezone": "UTC"
          }
        ]
      }
    }
  }
}
CWEOF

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

cat > /etc/systemd/system/crawler-web.service <<'UNITEOF'
[Unit]
Description=Manual ECS crawler trigger control plane
After=network.target

[Service]
EnvironmentFile=/etc/crawler-web.env
ExecStart=/usr/bin/python3 /opt/web-trigger-server.py
Restart=always
User=root
StandardOutput=append:/var/log/crawler-web.log
StandardError=append:/var/log/crawler-web.log

[Install]
WantedBy=multi-user.target
UNITEOF

systemctl daemon-reload
systemctl enable --now callback.service
systemctl enable --now crawler-web.service
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config \
  -m ec2 \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json \
  -s
echo "validation ok" > /tmp/ready
