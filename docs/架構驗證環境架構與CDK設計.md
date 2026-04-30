# Sinopac Crawler 架構驗證環境設計

## 目標

純架構驗證（smoke test），用真實樣本爬蟲驗證以下端到端業務鏈：

1. **外網 → S3**：Public Lambda（無 VPC）+ Fargate（public subnet 公開 IP）爬 cbc.gov.tw，寫入 S3
2. **S3 trigger → Lambda**：exec-result bucket `ObjectCreated:Put` 觸發 Internal Lambda
3. **Lambda → 內網 EC2 檔案寫入**：Internal Lambda（在 private subnet 的 VPC 內 Lambda）HTTP POST 到 EC2 私有 IP:8080，EC2 callback server 把 POST body 寫到 `/tmp/internal-callback/<ts>.json`
4. **EC2 在內網**：EC2 放 private subnet，無 EIP、無公網 IP，只接受 VPC 內流量

但不部署應用平台：

- 不裝 Tomcat（用 Python stdlib HTTP server 取代）
- 不裝 MySQL
- 不上傳 ROOT.war
- 不掛真 Lambda layer
- 不做 EBS snapshot

樣本爬蟲標的：`https://www.cbc.gov.tw/tw/lp-645-1.html`（中央銀行匯率公告頁）。

## 元件位置（外網 vs 內網）

| 元件 | 位置 | 理由 |
|---|---|---|
| Public Lambda（爬蟲） | **外網**（不掛 VPC） | 直接走 AWS managed network 出公網爬 cbc.gov.tw，免 NAT |
| Fargate（爬蟲） | **外網**（public subnet + 公開 IP） | 同上，省 NAT 成本 |
| Internal Lambda（callback） | **內網**（private subnet） | 需呼叫內網 EC2 私有 IP，必須在 VPC 內 |
| EC2（callback server） | **內網**（private subnet） | 沙盒安全邊界，不對外服務 |

## 驗證鏈路圖

```mermaid
flowchart LR
    EB[EventBridge schedule] --> L1
    Manual[手動 run-task] --> ECS

    subgraph External[外網 / AWS managed network]
      L1[Public Lambda - cbc crawler]
    end

    subgraph VPC[VPC 10.40.0.0/16]
      subgraph Public[Public subnet 10.40.1.0/24 - IGW route]
        ECS[ECS Fargate - cbc crawler 公開 IP]
      end
      subgraph Private[Private subnet 10.40.10.0/24 - 無 IGW、無 NAT]
        EC2[EC2 t4g.nano - private IP only<br/>callback HTTP :8080]
        L2[Internal Lambda - 在 VPC 內]
      end
    end

    L1 -->|"PUT cbc/&lt;ts&gt;.html"| S3DATA[(S3 crawler bucket)]
    L1 -->|"PUT cbc/&lt;ts&gt;.result.json"| S3RESULT[(S3 exec-result bucket)]
    ECS -->|"PUT cbc/&lt;ts&gt;.fargate.html"| S3DATA

    S3RESULT -.ObjectCreated:Put.-> L2
    L2 -->|"GET object via S3 Gateway Endpoint"| S3RESULT
    L2 -->|"POST to private IP:8080"| EC2
    EC2 -->|"寫 /tmp/internal-callback/&lt;ts&gt;.json"| FILE[(EC2 本機檔案)]

    SGW[S3 Gateway Endpoint] -.private subnet route.-> S3DATA
    SGW -.private subnet route.-> S3RESULT
```

## VPC 拓樸

| Subnet | CIDR | AZ | 路由 | 部署 |
|---|---|---|---|---|
| Public | `10.40.1.0/24` | ap-east-2a | local；0.0.0.0/0 → IGW | Fargate |
| Private | `10.40.10.0/24` | ap-east-2a | local；S3 → Gateway Endpoint（無 0.0.0.0/0 預設路由） | EC2、Internal Lambda |

- 1 個 IGW（給 Fargate 出公網爬 cbc.gov.tw）
- 1 個 **S3 Gateway Endpoint（免費）**：讓 private subnet 的 Internal Lambda 能讀 S3 物件
- **不建 NAT Gateway**（省 $1.49/day）：因 Public Lambda 在外網、Internal Lambda 不需出公網
- **不建 Interface VPC Endpoint**（省 $2.02/day）：EC2 因此無法用 SSM Session Manager；驗證刻意省略

## 與其他環境的關鍵差異

| 元件 | UAT / Prod | 架構驗證 |
|---|---|---|
| EC2 placement | private subnet（prod）/ public subnet（UAT） | **private subnet** |
| EC2 規格 | t3.large / t3.medium | t4g.nano（ARM 最低） |
| EC2 user data | 安裝 OpenJDK + Tomcat + MySQL | **Python stdlib HTTP callback server** |
| EC2 對外 IP | EIP / ALB | 無 EIP、無公網 IP |
| EC2 內部 API | Tomcat 8080（ROOT.war） | Python BaseHTTPRequestHandler:8080 |
| 內部 callback 落地 | DB 寫入 + email | `/tmp/internal-callback/<ts>.json` 檔案 |
| Public Lambda placement | AWS managed（PDF 等價） | 外網（不掛 VPC） |
| Internal Lambda placement | private subnet | private subnet |
| Fargate placement | private subnet（PDF prod） | **public subnet（沙盒省 NAT）** |
| EBS data volume | 50–200 GiB | 不建 |
| EBS Snapshot | 每日 | **不做** |
| Lambda code | 真 crawler 邏輯 + layer | **真 cbc.gov.tw 爬蟲樣本，無 layer** |
| Fargate image | 真 ECR image | CDK DockerImageAsset 自 build |
| MySQL / Tomcat / ROOT.war | 有 | 完全不建 |
| S3 Gateway Endpoint | 有 | 有（免費） |
| Interface VPC Endpoint | 3 個 | 不建 |
| NAT Gateway | 有 | 不建 |

## 預期驗證項目（尚未實測）

下列為 cdk deploy 完後**預期**逐項檢查；目前 repo 內尚無自動化驗證腳本或實測紀錄，部署完需手動執行。

1. `cdk deploy --all` 成功，4 個 stack `CREATE_COMPLETE`
2. EC2 `running`，**無 Public IP**（驗證在內網），有 Private IP
3. `aws lambda invoke --function-name crawler-sandbox-public-lambda /tmp/out.json` 回 200
4. S3 crawler bucket 出現 `cbc/<ts>.html`，size > 0
5. S3 exec-result bucket 出現 `cbc/<ts>.result.json`
6. 觀察 CloudWatch log `/aws/lambda/crawler-sandbox-internal-lambda`：
   - 看到 S3 PUT 事件
   - 看到 `EC2 callback 200: {"saved": "/tmp/internal-callback/<ts>.json", "size": <n>}`
7. **驗證 EC2 內檔案寫入**：透過手動觸發 Internal Lambda（或從 EventBridge 觸發 Public Lambda 自然走完整鏈路），確認 Internal Lambda log 出現 `EC2 callback 200`
8. EventBridge 規則 `crawler-sandbox-daily-trigger` 為 `ENABLED`
9. 手動執行 Fargate task（範例見下節），預期 task `STOPPED` 且 exit code 0
10. S3 crawler bucket 出現 `.fargate.html`
11. 所有資源帶 tag：`Project=crawler`、`Environment=sandbox`、`ManagedBy=cdk`
12. `cdk destroy --all` 完整清空（destroy 後對 console / `aws ec2 describe-vpc-endpoints` 等做殘留檢查）

實測完成後，把上列改為實際結果並補成本對帳數字。

### 手動執行 Fargate task

stack output 提供四個值：`FargateClusterName`、`FargateTaskDefinitionFamily`、`FargateRunSubnetId`、`FargateRunSecurityGroupId`。執行範例：

```bash
aws ecs run-task \
  --cluster crawler-sandbox-cluster \
  --task-definition crawler-sandbox-fargate-task \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[<FargateRunSubnetId>],securityGroups=[<FargateRunSecurityGroupId>],assignPublicIp=ENABLED}"
```

`assignPublicIp=ENABLED` 由命令端帶入，不存在 task definition 中。

## CDK 專案切分

維持 4 個 stack，與 UAT / prod 共用程式碼：

### NetworkStack
- VPC `10.40.0.0/16`
- Public subnet `10.40.1.0/24`、Private subnet `10.40.10.0/24`，皆 ap-east-2a
- IGW（public 路由）
- **S3 Gateway Endpoint**：附加到 private subnet 路由表（免費）
- 無 NAT、無 Interface Endpoint
- SG：
  - `ec2-sg`：inbound TCP 8080 只允許 `lambda-vpc-sg`；outbound none
  - `lambda-vpc-sg`：outbound TCP 8080 → `ec2-sg`、outbound HTTPS（給 S3 Gateway Endpoint）
  - `fargate-sg`：outbound HTTPS（cbc.gov.tw + S3）

### DataAppStack
- EC2 × 1（**t4g.nano**，**private subnet**）
- AMI：Amazon Linux 2023 ARM
- EBS root 8 GiB gp3
- **無 EBS data volume**
- **無 snapshot**
- **無 Elastic IP**、**無 Public IP**
- IAM role：S3 RW、CloudWatch logs（無需 SSM 權限）
- user data：寫 `/opt/callback-server.py`、systemd unit、啟用 service
- S3 bucket × 2，SSE-S3、Block Public Access、`autoDeleteObjects: true`、`removalPolicy: DESTROY`

### ComputeCrawlerStack
- Public Lambda：`crawler-sandbox-public-lambda`
  - **不掛 VPC**（外網）
  - Python 3.11、timeout 30s、memory 256 MB
  - 程式檔：`infra/lib/lambda/public-crawler/index.py`，爬 cbc.gov.tw → 寫 S3
  - 環境變數由 CDK 直接注入：`TARGET_URL`、`DATA_BUCKET`、`RESULT_BUCKET`（**不從 SSM 讀**）
  - EventBridge 規則 `rate(1 day)` 自動觸發
- Internal Lambda：`crawler-sandbox-internal-lambda`
  - **掛 private subnet + lambda-vpc-sg**（內網）
  - 程式檔：`infra/lib/lambda/internal-callback/index.py`，讀 S3 物件 → POST 到 EC2 `EC2_PRIVATE_IP:EC2_CALLBACK_PORT/result`
  - 環境變數由 CDK 直接注入：`EC2_PRIVATE_IP`（從 `ec2.instancePrivateIp` token）、`EC2_CALLBACK_PORT`（從 `config.ec2CallbackPort`）
  - S3 trigger：exec-result bucket、`ObjectCreated:Put`
- Fargate container image：使用 `DockerImageAsset` 從 `infra/lib/fargate/Dockerfile` 自動 build，推到 **CDK bootstrap asset repository**（`cdk-hnb659fds-container-assets-<account>-<region>`）。本 stack **不**顯式建立業務用 ECR repository。
- ECS Fargate cluster + task definition
  - container image：來自上述 DockerImageAsset
  - command：`python main.py`
  - 0.25 vCPU / 0.5 GB
  - 環境變數由 CDK 直接注入：`S3_FILE_BUCKET`、`TARGET_URL`（**不從 SSM 讀**）
  - **執行方式：手動 `aws ecs run-task`**（沒 FargateService、沒 EventBridge 排程）。stack 輸出 `FargateClusterName` / `FargateTaskDefinitionFamily` / `FargateRunSubnetId`（public subnet）/ `FargateRunSecurityGroupId`（fargate-sg）四項，由人工組成 network configuration 後執行。`assignPublicIp=ENABLED` 由 run-task 命令帶入，不在 task definition 中。
- CloudWatch log groups，retention 1 天，`removalPolicy: DESTROY`

### ConfigStack
靜態 placeholder + 公開常數，共 7 個 SSM 參數。bucket name 和 EC2 private IP 需要實際資源 token，**改由 DataAppStack 寫入**，避免 placeholder 流到下游。

- `/crawler/sandbox/db/host = unused`
- `/crawler/sandbox/db/port = 0`
- `/crawler/sandbox/db/username = unused`
- `/crawler/sandbox/db/password = unused`（一般 String，非 SecureString）
- `/crawler/sandbox/lambda/layer1-arn = unused`
- `/crawler/sandbox/aws/region = ap-east-2`
- `/crawler/sandbox/crawler/target-url = https://www.cbc.gov.tw/tw/lp-645-1.html`

DataAppStack 額外寫入 3 個（總計 10 個）：

- `/crawler/sandbox/s3/data-bucket`（從 `dataBucket.bucketName`）
- `/crawler/sandbox/s3/result-bucket`（從 `resultBucket.bucketName`）
- `/crawler/sandbox/ec2/private-ip`（從 `ec2.instancePrivateIp`）

這 10 個 SSM 參數目前是「結構驗證」用途；Lambda / Fargate runtime **不**讀 SSM，因此沒給 `ssm:GetParameter` 權限。

## EC2 user data（內網 callback server）

```bash
#!/bin/bash
set -e

mkdir -p /opt /tmp/internal-callback

cat > /opt/callback-server.py <<'PYEOF'
from http.server import BaseHTTPRequestHandler, HTTPServer
import os, json
from datetime import datetime

LOG_DIR = "/tmp/internal-callback"
os.makedirs(LOG_DIR, exist_ok=True)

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
    HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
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
```

EC2 不需要外連、不需要 yum install：Python 3 在 Amazon Linux 2023 內建。

## Lambda 程式碼

### Public Lambda（外網，無 VPC）

```python
import os, json, urllib.request, boto3
from datetime import datetime

TARGET_URL = os.environ["TARGET_URL"]
DATA_BUCKET = os.environ["DATA_BUCKET"]
RESULT_BUCKET = os.environ["RESULT_BUCKET"]

def lambda_handler(event, context):
    req = urllib.request.Request(
        TARGET_URL,
        headers={"User-Agent": "Mozilla/5.0 sandbox-public-lambda"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        body = resp.read()
    ts = datetime.utcnow().strftime("%Y%m%d_%H%M%S")
    s3 = boto3.client("s3")
    raw_key = f"cbc/{ts}.html"
    s3.put_object(Bucket=DATA_BUCKET, Key=raw_key, Body=body, ContentType="text/html")
    result_key = f"cbc/{ts}.result.json"
    s3.put_object(
        Bucket=RESULT_BUCKET,
        Key=result_key,
        Body=json.dumps({"ts": ts, "size": len(body), "raw": raw_key}).encode(),
        ContentType="application/json",
    )
    return {"statusCode": 200, "raw": raw_key, "result": result_key}
```

### Internal Lambda（內網 VPC、寫入 EC2）

```python
import os, json, urllib.request, boto3

EC2_HOST = os.environ["EC2_PRIVATE_IP"]
EC2_PORT = "8080"

def lambda_handler(event, context):
    s3 = boto3.client("s3")
    processed = 0
    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        key = record["s3"]["object"]["key"]
        print(f"reading s3://{bucket}/{key}")
        obj = s3.get_object(Bucket=bucket, Key=key)
        body = obj["Body"].read()

        url = f"http://{EC2_HOST}:{EC2_PORT}/result"
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            print(f"EC2 callback {resp.status}: {resp.read().decode()}")
        processed += 1
    return {"statusCode": 200, "processed": processed}
```

## Fargate 容器（外網，public subnet）

`infra/lib/fargate/Dockerfile`：

```dockerfile
FROM python:3.11-slim
RUN pip install --no-cache-dir boto3
WORKDIR /app
COPY main.py /app/
CMD ["python", "main.py"]
```

`infra/lib/fargate/main.py`：

```python
import os, urllib.request, boto3
from datetime import datetime

TARGET_URL = os.environ.get("TARGET_URL", "https://www.cbc.gov.tw/tw/lp-645-1.html")

def main():
    bucket = os.environ["S3_FILE_BUCKET"]
    req = urllib.request.Request(
        TARGET_URL, headers={"User-Agent": "Mozilla/5.0 sandbox-fargate"}
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        body = resp.read()
    ts = datetime.utcnow().strftime("%Y%m%d_%H%M%S")
    key = f"cbc/{ts}.fargate.html"
    boto3.client("s3").put_object(
        Bucket=bucket, Key=key, Body=body, ContentType="text/html"
    )
    print(f"saved s3://{bucket}/{key}")

if __name__ == "__main__":
    main()
```

## 安全邊界

| 流量 | 來源 | 目標 | port | 規則 |
|---|---|---|---|---|
| Lambda → cbc.gov.tw | Public Lambda（無 VPC） | 公網 | 443 | AWS managed |
| Fargate → cbc.gov.tw | Fargate（public subnet 公開 IP） | 公網 | 443 | IGW |
| Lambda → S3 | Public Lambda | S3 | 443 | AWS managed |
| Fargate → S3 | Fargate | S3 | 443 | IGW |
| S3 trigger → Internal Lambda | S3 service | Internal Lambda | - | AWS event |
| Internal Lambda → S3 | Lambda（private） | S3 | 443 | **S3 Gateway Endpoint** |
| Internal Lambda → EC2 | Lambda（private） | EC2（private） | 8080 | VPC 內路由，SG `lambda-vpc-sg` → `ec2-sg` |

EC2 SG **不開 22**、**不開對外 HTTP**。EC2 純內網，唯一接受的流量是來自 lambda-vpc-sg 的 8080。

## 部署流程

1. `cdk bootstrap`（首次）
2. `cdk deploy --all`（含 Docker 自動 build）
3. 跑 Validation Checklist
4. `cdk destroy --all`

完整 cycle < 30 分鐘。

## 不在驗證範圍

- 應用功能正確性
- HTML 解析正確性（只驗證能抓回來、能傳給 EC2）
- DB 寫入（用檔案取代）
- TLS / 認證
- 反爬機制突破
- EC2 SSH / SSM Session Manager 登入（沙盒刻意取消）

## 沙盒觀察 EC2 的方式

EC2 在 private subnet、無 SSM 權限、無 NAT，正常情況下無法登入。
驗證 EC2 user data 是否成功的方式：

- **間接驗證**：Internal Lambda log 出現 `EC2 callback 200: {"saved": ...}` 表示 callback server 正常
- **EC2 console System Log**：CloudFormation console → EC2 → Actions → Monitor and troubleshoot → Get system log，可看 user data 執行輸出
- **如需登入除錯**：暫時加 SSM Interface Endpoint 三件套（ssm、ssmmessages、ec2messages，每日 +$1.01），驗證後拆除

## 驗證 → UAT → Prod 銜接

1. EC2 user data 把 callback server 換成裝 Tomcat + 部署 ROOT.war
2. EC2 IAM 加 RDS / SSM SecureString 讀取權限
3. EC2 規格升 t3.large（UAT）/ t3.medium ×2（prod）
4. Internal Lambda 的 EC2 IP 改用 ALB 內部 DNS
5. 加 RDS 或 EC2 自架 MySQL（依環境）
6. Lambda 程式換真 crawler，掛 4 個 layer
7. Fargate Dockerfile 換 PDF 規格的 scrapy + crochet + openpyxl + pandas
8. SSM placeholder 換真實值（含 SecureString）
9. 加 ALB、Route53、ACM、Interface VPC Endpoint、NAT
10. EBS data volume + snapshot lifecycle 加回（prod / UAT）

CDK 結構不變，只是把 placeholder 換成真實 artifact。
