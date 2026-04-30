#!/bin/bash
set -e

REGION="__REGION__"
TUNNEL_TOKEN_PARAM="__TUNNEL_TOKEN_PARAM__"
LOG_GROUP="__LOG_GROUP__"

# CloudWatch agent for cloudflared journal forwarding
dnf install -y amazon-cloudwatch-agent

# Cloudflared (ARM64 RPM)
curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64.rpm -o /tmp/cloudflared.rpm
dnf install -y /tmp/cloudflared.rpm

# Fetch tunnel token from SSM SecureString (one-shot at boot)
TUNNEL_TOKEN=$(aws --region "${REGION}" ssm get-parameter \
  --name "${TUNNEL_TOKEN_PARAM}" \
  --with-decryption \
  --query Parameter.Value \
  --output text)

if [ -z "${TUNNEL_TOKEN}" ] || [ "${TUNNEL_TOKEN}" = "None" ]; then
  echo "ERROR: tunnel token not found at ${TUNNEL_TOKEN_PARAM}" >&2
  exit 1
fi

mkdir -p /etc/cloudflared
install -m 600 /dev/stdin /etc/cloudflared/.env <<ENVEOF
TUNNEL_TOKEN=${TUNNEL_TOKEN}
ENVEOF

cat > /etc/systemd/system/cloudflared.service <<'UNITEOF'
[Unit]
Description=Cloudflare Tunnel
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/cloudflared/.env
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token ${TUNNEL_TOKEN}
Restart=on-failure
RestartSec=5
User=root
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNITEOF

# CloudWatch agent: tail cloudflared journal → log group
cat > /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json <<CWEOF
{
  "logs": {
    "logs_collected": {
      "files": {
        "collect_list": [
          {
            "file_path": "/var/log/cloudflared.log",
            "log_group_name": "${LOG_GROUP}",
            "log_stream_name": "{instance_id}",
            "retention_in_days": 1
          }
        ]
      }
    }
  }
}
CWEOF

# Forward cloudflared journal to file (CloudWatch agent picks up file)
cat > /etc/systemd/system/cloudflared-journal-tee.service <<'TEEEOF'
[Unit]
Description=Tee cloudflared journal to /var/log/cloudflared.log
After=cloudflared.service
Requires=cloudflared.service

[Service]
ExecStart=/bin/sh -c "journalctl -u cloudflared.service -f --no-pager >> /var/log/cloudflared.log"
Restart=always
User=root

[Install]
WantedBy=multi-user.target
TEEEOF

touch /var/log/cloudflared.log
chown root:root /var/log/cloudflared.log

systemctl daemon-reload
systemctl enable --now cloudflared.service
systemctl enable --now cloudflared-journal-tee.service
systemctl enable --now amazon-cloudwatch-agent.service || true

echo "validation ok" > /tmp/ready
