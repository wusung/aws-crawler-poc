# Sinopac Crawler 架構驗證環境設計

## 目標

純架構驗證（smoke test），用真實樣本爬蟲驗證以下端到端業務鏈：

1. **外網 → S3**：Public Lambda（無 VPC）+ Fargate（public subnet 公開 IPv4）爬 cbc.gov.tw，寫入 S3（raw HTML → data bucket、result JSON → result bucket）
2. **S3 trigger → Lambda**：result bucket `ObjectCreated:Put` 觸發 Internal Lambda
3. **Lambda → 內網 EC2 檔案寫入**：Internal Lambda（在 private subnet 的 VPC 內 Lambda）HTTP POST 到 EC2 IPv6 GUA:8080，EC2 callback server 把 POST body 寫到 `/tmp/internal-callback/<ts>.json`
4. **EC2 在內網**：EC2 放 private subnet，無 EIP、無 Public IPv4、有 IPv6 GUA，只接受 VPC 內流量與 ALB 轉發
5. **公網 → 內網 EC2 web-trigger**：internet-facing ALB（HTTP listener，無 ACM cert / DNS）轉發到 EC2 web-trigger `:8090`；`POST /crawl` 由 EC2 呼叫 ECS RunTask 起 ad-hoc Fargate job，`GET /health` 為健康檢查
6. **ECS 排程**：EventBridge `rate(1 day)` 直接觸發 ECS Fargate task（已取代原本的 Lambda 排程路徑）

公網入口採 internet-facing ALB → 內網 EC2 web-trigger 鏈路，作為「公網打不到 EC2 但 ALB 可以」的安全邊界驗證；不部署 ACM cert / Route53 / WAF。

但不部署應用平台：

- 不裝 Tomcat（用 Python stdlib HTTP server 取代）
- 不裝 MySQL
- 不上傳 ROOT.war
- 不掛真 Lambda layer
- 不做 EBS snapshot

樣本爬蟲標的：`https://www.cbc.gov.tw/tw/lp-645-1.html`（中央銀行匯率公告頁）。

## 網路協定基線：IPv6 為主、IPv4 僅在硬限制處保留

VPC 與所有 subnet 啟用 dual-stack（IPv4 + AWS-allocated IPv6 `/56`）。資源預設走 IPv6；只有以下兩個位置必須 IPv4：

| 必須 IPv4 的位置 | 原因 | 影響 |
|---|---|---|
| Fargate → cbc.gov.tw | `dig AAAA www.cbc.gov.tw` 無 AAAA 紀錄，目標站點 IPv4-only | Fargate task 仍需 auto-assign Public IPv4，task 跑 ~20 秒，每次 ~$0.000028 |
| Public Lambda（無 VPC） | AWS managed network 自動處理，使用者不可控 | $0，無 hourly fee |

其餘流量全 IPv6：

- VPC 內 Internal Lambda → 目標 EC2 callback：走 IPv6 GUA
- 私有 subnet 對外 IPv6 出口走 **Egress-Only Internet Gateway（EOIGW，免費）**，禁止任何 IPv6 inbound

不採 NAT64/DNS64：唯一 IPv4-only 目標（cbc.gov.tw）由 Fargate / Public Lambda 直接 IPv4 出，避免引入 NAT Gateway（$1.49/day）。

## 元件位置（外網 vs 內網）

| 元件 | 位置 | 對外網位 | 理由 |
|---|---|---|---|
| Public Lambda（爬蟲） | **外網**（不掛 VPC） | AWS managed | 直接走 AWS managed network 出公網爬 cbc.gov.tw，免 NAT |
| Fargate（爬蟲） | **外網**（public subnet A，dual-stack） | auto-assign Public IPv4 + IPv6 GUA | cbc.gov.tw IPv4-only，必須 IPv4 出網；task 跑完即釋放 |
| Internal Lambda（callback） | **內網**（private subnet） | IPv6 GUA（VPC 內） | 需呼叫目標 EC2 IPv6:8080，掛 VPC dual-stack |
| 目標 EC2（callback + web-trigger） | **內網**（private subnet） | IPv6 GUA（VPC 內）+ private IPv4，無 Public IPv4 | POC 安全邊界核心驗證點；同時提供 ALB 後端 web-trigger |
| ALB（公網入口） | **外網**（public subnet A + B，≥ 2 AZ） | DNS name + Public IPv4 / IPv6 | AWS-managed LB；HTTP listener:80 → EC2 instance target:8090 |

## 驗證鏈路圖

```mermaid
flowchart LR
    EB[EventBridge schedule rate 1 day] --> ECS
    Manual[手動 invoke / curl] --> L1
    Internet[公網 client] --> ALB

    subgraph External[外網 / AWS managed network]
      L1[Public Lambda - cbc crawler]
    end

    subgraph VPC[VPC 10.40.0.0/16 + IPv6 /56 dual-stack]
      subgraph PublicA[Public subnet A 10.40.1.0/24 + IPv6 /64<br/>IGW route v4 + v6]
        ECS[ECS Fargate - cbc crawler<br/>IPv4 + IPv6]
        ALB[Public ALB<br/>HTTP :80]
      end
      subgraph PublicB[Public subnet B 10.40.2.0/24<br/>IPv4-only, ALB 2nd AZ]
        ALB
      end
      subgraph Private[Private subnet 10.40.10.0/24 + IPv6 /64<br/>無 NAT、EOIGW v6 only-out]
        EC2[目標 EC2 t4g.micro<br/>IPv6 GUA + 私有 IPv4<br/>callback :8080 + web-trigger :8090]
        L2[Internal Lambda - VPC dual-stack]
        EICE[EC2 Instance Connect Endpoint<br/>管理通道]
      end
    end

    Admin[管理者 with AWS 認證] -.AWS API control plane.-> EICE
    EICE -.SSH 22 私有路徑.-> EC2

    L1 -->|"PUT cbc/&lt;ts&gt;.html"| S3DATA[(S3 data bucket)]
    L1 -->|"PUT cbc/&lt;ts&gt;.result.json"| S3RESULT[(S3 result bucket)]
    ECS -->|"PUT raw HTML"| S3DATA
    ECS -->|"PUT result JSON"| S3RESULT

    S3RESULT -.ObjectCreated:Put.-> L2
    L2 -->|"GET object via S3 Gateway Endpoint"| S3RESULT
    L2 -->|"POST [IPv6 GUA]:8080"| EC2
    EC2 -->|"寫 /tmp/internal-callback/&lt;ts&gt;.json"| FILE[(EC2 本機檔案)]

    ALB -->|"HTTP :8090 instance target"| EC2
    EC2 -.AWS CLI v6 dualstack.-> ECSAPI[(ECS RunTask API)]
    ECSAPI --> ECS

    SGW[S3 Gateway Endpoint] -.private subnet route.-> S3DATA
    SGW -.private subnet route.-> S3RESULT
```

## VPC 拓樸

VPC `10.40.0.0/16` + AWS-allocated IPv6 `/56`（CDK L1 `CfnVPCCidrBlock` 加 `amazonProvidedIpv6CidrBlock: true`）。3 個 subnet 跨 2 AZ 以滿足 ALB 最低拓樸需求。

| Subnet | IPv4 CIDR | IPv6 CIDR | AZ | IPv4 路由 | IPv6 路由 | 部署 |
|---|---|---|---|---|---|---|
| Public A | `10.40.1.0/24` | `<vpc>:00::/64` | ap-east-2a | local；0.0.0.0/0 → IGW | local；::/0 → IGW | Fargate、ALB ENI |
| Public B | `10.40.2.0/24` | – | ap-east-2b | local；0.0.0.0/0 → IGW | – | ALB ENI（IPv4-only，僅為 ≥ 2 AZ 要求） |
| Private | `10.40.10.0/24` | `<vpc>:0a::/64` | ap-east-2a | local；S3 → Gateway Endpoint | local；::/0 → **EOIGW**；S3 → Gateway Endpoint | 目標 EC2、Internal Lambda、EICE |

- 1 個 IGW（public subnet A IPv4 + IPv6 出網；public subnet B IPv4 出網）
- 1 個 **Egress-Only Internet Gateway（EOIGW，免費）**：附在 private subnet 路由表 `::/0`，提供 IPv6 outbound、阻擋所有 IPv6 inbound（功能等同 IPv4 NAT Gateway 但免費，不支援 NAT64）
- 1 個 **S3 Gateway Endpoint（免費）**：附在 private subnet 路由表，給 Internal Lambda + EC2 dnf install + web-trigger AWS CLI 用
- 1 個 **EC2 Instance Connect Endpoint（EICE，免 hourly fee）**：附在 private subnet，管理者進目標 EC2 的唯一通道
- 1 個 **Application Load Balancer（internet-facing）**：跨 public subnet A + B（ALB 強制 ≥ 2 AZ），HTTP listener:80 → instance target EC2:8090；無 ACM cert / Route53
- **不建 NAT Gateway**（省 $1.49/day）：cbc.gov.tw 由 Fargate / Public Lambda 直接 IPv4 出，內網 IPv4 outbound 需求只剩 S3（走 Gateway Endpoint，免費）；IPv6 outbound 由 EOIGW 處理
- **不建 Interface VPC Endpoint**（省 $2.02/day）：放棄 SSM Session Manager；管理通道改用 EICE
- **EICE 配額**：AWS 硬性限制每 VPC 與每 subnet 各 1 個（不可調升）；部署前確認該 VPC 無手動殘留 EICE
- **不建 NAT64**：唯一 IPv4-only 目標是 cbc.gov.tw，由 Fargate / Public Lambda 直接 IPv4 處理，避免 NAT Gateway 成本

## 與其他環境的關鍵差異

| 元件 | UAT / Prod | 架構驗證 |
|---|---|---|
| 網路協定 | IPv4-only（PDF 既有） | **dual-stack，IPv6 為主** |
| 目標 EC2 placement | private subnet（prod）/ public subnet（UAT） | **private subnet** |
| 目標 EC2 規格 | t3.large / t3.medium | t4g.micro（ARM；Free Tier，`t4g.nano` 在新帳號被拒） |
| 目標 EC2 user data | 安裝 OpenJDK + Tomcat + MySQL | **Python stdlib dual-stack callback server (`:8080`) + web-trigger server (`:8090`) + CloudWatch Agent** |
| 目標 EC2 對外 IP | EIP / ALB | 無 EIP、無 Public IPv4；有 IPv6 GUA 但路由由 EOIGW 限制為 outbound-only |
| 目標 EC2 內部 API | Tomcat 8080（ROOT.war） | Python `BaseHTTPRequestHandler` 監聽 `[::]:8080` callback、`[::]:8090` web-trigger（皆 IPV6_V6ONLY=0 雙堆疊） |
| 目標 EC2 對外 API（trigger） | Tomcat 8080 透過 ALB | EC2:8090 透過 ALB instance target，路徑 `/health` + `/crawl`，後者呼叫 ECS RunTask |
| 內部 callback 落地 | DB 寫入 + email | `/tmp/internal-callback/<ts>.json` 檔案 |
| Public Lambda placement | AWS managed（PDF 等價） | 外網（不掛 VPC） |
| Internal Lambda placement | private subnet | private subnet（VPC dual-stack、`ipv6AllowedForDualStack: true`） |
| Internal Lambda → EC2 path | Tomcat IPv4 私有 IP | **EC2 IPv6 GUA**（`http://[<ipv6>]:8080/result`） |
| Fargate placement | private subnet（PDF prod） | **public subnet A（沙盒省 NAT）** |
| Fargate 出網 | private NAT | auto-assign Public IPv4（cbc.gov.tw IPv4-only）+ IPv6 |
| Fargate 觸發 | EventBridge / SQS | EventBridge `rate(1 day)` ECS task + EC2 web-trigger ad-hoc RunTask（雙路徑） |
| Fargate 寫入 | RDS + S3 | **raw HTML → data-bucket、result JSON → result-bucket（分流）** |
| 對外 ingress | ALB + ACM + Route53 | **internet-facing ALB（HTTP listener，無 ACM / DNS）→ EC2:8090** |
| ALB target | Tomcat ROOT.war | EC2 web-trigger Python server（`/crawl` + `/health`） |
| EBS data volume | 50–200 GiB | 不建 |
| EBS Snapshot | 每日 | **不做** |
| Lambda code | 真 crawler 邏輯 + layer | **真 cbc.gov.tw 爬蟲樣本，無 layer** |
| Fargate image | 真 ECR image | CDK DockerImageAsset 自 build |
| MySQL / Tomcat / ROOT.war | 有 | 完全不建 |
| S3 Gateway Endpoint | 有 | 有（免費） |
| Egress-Only IGW | 否 / NAT 取代 | **有 1 個（免費，private subnet IPv6 outbound）** |
| Interface VPC Endpoint | 3 個 | 不建 |
| EC2 Instance Connect Endpoint | 通常無（用 SSM） | **有 1 個（管理通道）** |
| NAT Gateway | 有 | 不建 |

## 預期驗證項目（尚未實測）

下列為 cdk deploy 完後**預期**逐項檢查；目前 repo 內尚無自動化驗證腳本或實測紀錄，部署完需手動執行。

1. `cdk deploy --all` 成功，5 個 stack `CREATE_COMPLETE`（Config / Network / DataApp / ComputeCrawler / Alb）
2. 目標 EC2 `running`，**PublicIpAddress 為 null**、有 IPv6 GUA、有 IPv4 私有 IP
3. `aws ec2 describe-vpc-endpoints` 顯示 1 個 S3 Gateway Endpoint；`aws ec2 describe-egress-only-internet-gateways` 顯示 1 個 EOIGW
4. `aws lambda invoke --function-name crawler-sandbox-public-lambda /tmp/out.json` 回 200
5. S3 data bucket 出現 `cbc/<ts>.html`，size > 0
6. S3 result bucket 出現 `cbc/<ts>.result.json`
7. CloudWatch log `/aws/lambda/crawler-sandbox-internal-lambda` 出現：
   - `reading s3://...`
   - `EC2 callback 200: {"saved": "/tmp/internal-callback/<ts>.json", "size": <n>}`，且 callback URL 形如 `http://[<ipv6 gua>]:8080/result`
8. EICE 連線：`aws ec2-instance-connect ssh --instance-id <目標 EC2 id>` 能登入；登入後 `curl -s http://169.254.169.254/latest/meta-data/public-ipv4` 為空、`curl -s http://169.254.169.254/latest/meta-data/ipv6` 有值
9. EventBridge 規則 `crawler-sandbox-daily-trigger` 為 `ENABLED`，target 為 ECS Fargate task
10. `aws ssm get-parameter --name /crawler/sandbox/ec2/instance-id` 與 `/crawler/sandbox/ec2/ipv6` 皆有值（ALB / Internal Lambda 透過 SSM dynamic reference 取用）
11. `curl http://<alb-dns>/health` 回 `{"status":"ok"}`
12. `curl -XPOST http://<alb-dns>/crawl -H 'X-Requested-By: alice'` 回 202 並起 Fargate task；task `STOPPED` 後 data-bucket / result-bucket 各多一份檔案
13. 所有資源帶 tag：`Project=crawler`、`Environment=sandbox`、`ManagedBy=cdk`
14. `cdk destroy --all` 完整清空（destroy 後人工檢查 S3 bucket、CW log、ENI、VPC endpoint、EICE、EOIGW、ALB、target group 殘留）

實測完成後，把上列改為實際結果並補成本對帳數字。

### 觸發 Fargate task 的兩條路徑

排程：EventBridge 規則 `crawler-sandbox-daily-trigger` 直接以 ECS task 為 target（`Schedule.expression(config.ecsScheduleExpression)`），不再經 Lambda。

ad-hoc：透過 ALB 打到 EC2 web-trigger：

```bash
curl -XPOST "http://<alb-dns>/crawl" \
  -H 'Content-Type: application/json' \
  -H 'X-Requested-By: alice' \
  -d '{"jobId":"manual-001","targetUrl":"https://www.cbc.gov.tw/tw/lp-645-1.html"}'
```

EC2 web-trigger 收到後，用 AWS CLI（`AWS_USE_DUALSTACK_ENDPOINT=true`，走 IPv6 → EOIGW）查 task definition / public subnet / fargate-sg，組 network configuration（`assignPublicIp=ENABLED`）後呼叫 `ecs run-task`。

debug：如需從本機直接執行，stack output 仍提供 `FargateClusterName`、`FargateTaskDefinitionFamily`、`FargateRunSubnetId`、`FargateRunSecurityGroupId`：

```bash
aws ecs run-task \
  --cluster crawler-sandbox-cluster \
  --task-definition crawler-sandbox-fargate-task \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[<FargateRunSubnetId>],securityGroups=[<FargateRunSecurityGroupId>],assignPublicIp=ENABLED}"
```

## CDK 專案切分

5 個 stack（依部署順序）：

### NetworkStack
- VPC `10.40.0.0/16` + AWS-allocated IPv6 `/56`（dual-stack）
- Public subnet A `10.40.1.0/24` + IPv6 `/64`（ap-east-2a，dual-stack，`assignIpv6AddressOnCreation: true`）
- Public subnet B `10.40.2.0/24`（ap-east-2b，**IPv4-only**，僅供 ALB ≥ 2 AZ 要求）
- Private subnet `10.40.10.0/24` + IPv6 `/64`（ap-east-2a）
- IGW（public 路由 v4 + v6；public B 只有 v4）
- **Egress-Only Internet Gateway**：附在 private subnet 路由表 `::/0`，免費，僅 IPv6 outbound
- **S3 Gateway Endpoint**：附加到 private subnet 路由表（免費，dual-stack 支援）
- **EC2 Instance Connect Endpoint**：附在 private subnet（免 hourly fee）；CDK 擁有；部署前清掉 VPC 內手動殘留 EICE
- 無 NAT、無 Interface Endpoint、無 NAT64
- SG（每條 IPv4 / IPv6 規則明確列出；同 SG ref 自動同時涵蓋 IPv4 + IPv6 流量）：
  - `ec2-sg`（目標 EC2）：
    - inbound TCP 8080 from `lambda-vpc-sg`（dual-stack via SG ref）
    - inbound TCP 8090 from `alb-sg`
    - inbound TCP 22 from `eice-sg`
    - outbound UDP 53 to VPC CIDR（DNS 至 AmazonProvidedDNS `.2` resolver）
    - outbound TCP 443 IPv4 to `0.0.0.0/0`（實際只到得了 S3 via Gateway Endpoint，無 NAT）
    - outbound TCP 443 IPv6 to `::/0`（AWS API endpoints via EOIGW，含 ECS RunTask、CloudWatch Logs、AL2023 dnf）
  - `alb-sg`：inbound TCP `albListenerPort` from `albAllowedCidrs`（每筆 CIDR 一條規則）、outbound TCP 8090 → `ec2-sg`
  - `lambda-vpc-sg`：outbound TCP 8080 → `ec2-sg`（dual-stack via SG ref）、outbound TCP 443 IPv4 + IPv6（S3 Gateway Endpoint）
  - `fargate-sg`：outbound TCP 443 IPv4（cbc.gov.tw IPv4-only + S3）
  - `eice-sg`：outbound TCP 22 → `ec2-sg`（IPv4）

### DataAppStack
- 目標 EC2 × 1（**t4g.micro**，**private subnet**，dual-stack）
- AMI：Amazon Linux 2023 ARM
- EBS root 8 GiB gp3（encrypted）
- **無 EBS data volume**
- **無 snapshot**
- **無 Elastic IP**、**無 Public IPv4**
- **`ipv6AddressCount: 1`**（escape hatch on `CfnInstance`，從 subnet IPv6 CIDR 自動分配 GUA；以 `AwsCustomResource` describeInstances 回讀 IPv6 寫入 SSM）
- IAM role：S3 RW（data + result bucket）、CloudWatch Logs put、`ecs:RunTask` / `ecs:ListTaskDefinitions` / `ecs:DescribeTaskDefinition`、`ec2:DescribeSubnets` / `ec2:DescribeSecurityGroups`、`iam:PassRole`（受 condition `iam:PassedToService = ecs-tasks.amazonaws.com` 限縮）；無 SSM 權限
- user data（`infra/lib/ec2/user-data.sh`）：
  - `dnf install -y amazon-cloudwatch-agent awscli`
  - 寫 `/opt/callback-server.py`（dual-stack listener，bind `[::]:8080`、`IPV6_V6ONLY=0`，POST 寫 `/tmp/internal-callback/<ts>.json`）
  - 寫 `/opt/web-trigger-server.py`（dual-stack listener，bind `[::]:<webTriggerPort>`，`POST /crawl` 用 AWS CLI 呼叫 ECS RunTask、`GET /health` 回 `{"status":"ok"}`）
  - 寫 `/etc/crawler-web.env`（含 `AWS_USE_DUALSTACK_ENDPOINT=true`、`CLUSTER_NAME` / `TASK_FAMILY` / `PUBLIC_SUBNET_NAME` / `FARGATE_SG_NAME` / `TARGET_URL` / `JOB_TYPE` / `JOB_TIMEOUT_SECONDS`）
  - 寫 `callback.service` + `crawler-web.service`，systemd 開機啟動
  - CloudWatch Agent config：`/var/log/crawler-web.log` → `/app/crawler-sandbox-web` log group，`endpoint_override: https://logs.<region>.api.aws`（dualstack endpoint，走 IPv6 EOIGW）
- S3 bucket × 2（data-bucket、result-bucket），SSE-S3、Block Public Access、`enforceSSL: true`、`autoDeleteObjects: true`、`removalPolicy: DESTROY`，bucket name 含 account id 確保唯一

### ComputeCrawlerStack
- Public Lambda：`crawler-sandbox-public-lambda`
  - **不掛 VPC**（外網）
  - Python 3.11、timeout 30s、memory 256 MB
  - 程式檔：`infra/lib/lambda/public-crawler/index.py`，爬 cbc.gov.tw → 寫 S3
  - 環境變數由 CDK 直接注入：`TARGET_URL`、`DATA_BUCKET`、`RESULT_BUCKET`（**不從 SSM 讀**）
  - 不掛 EventBridge 排程（Fargate 接手日排程）；可手動 `aws lambda invoke` 用作 smoke test
- Internal Lambda：`crawler-sandbox-internal-lambda`
  - **掛 private subnet + lambda-vpc-sg**（內網），`ipv6AllowedForDualStack: true`（L1 `CfnFunction.VpcConfig` escape hatch）
  - 程式檔：`infra/lib/lambda/internal-callback/index.py`，讀 S3 物件 → POST 到 EC2 `http://[<EC2_IPV6>]:<EC2_CALLBACK_PORT>/result`
  - 環境變數由 CDK 直接注入：`EC2_IPV6`（**透過 SSM dynamic reference** `StringParameter.valueForStringParameter(naming.ssmPath("ec2", "ipv6"))`，避免 cross-stack export 鎖住 EC2 replacement）、`EC2_CALLBACK_PORT`（從 `config.ec2CallbackPort`）
  - URL 組合在程式內處理 IPv6 literal 加方括號：`f"http://[{EC2_IPV6}]:{EC2_CALLBACK_PORT}/result"`
  - S3 trigger：result bucket、`ObjectCreated:Put`
- Fargate container image：使用 `DockerImageAsset` 從 `infra/lib/fargate/Dockerfile` 自動 build，推到 **CDK bootstrap asset repository**（`cdk-hnb659fds-container-assets-<account>-<region>`）。本 stack **不**顯式建立業務用 ECR repository。
- ECS Fargate cluster + task definition
  - container image：來自上述 DockerImageAsset
  - command：`python main.py`
  - 0.25 vCPU / 0.5 GB
  - 環境變數由 CDK 直接注入：`S3_FILE_BUCKET`（data-bucket）、`S3_RESULT_BUCKET`（result-bucket）、`TARGET_URL`、`JOB_TYPE`、`TRIGGER_TYPE`、`JOB_ID`、`JOB_TIMEOUT_SECONDS`、`REQUESTED_BY`
  - task IAM role：`s3:PutObject` 限定 data-bucket + result-bucket（raw → data、result → result 分流）
- EventBridge 規則 `crawler-sandbox-daily-trigger`（`rate(1 day)`，由 `config.ecsScheduleExpression` 控制），target 直接是 ECS Fargate task（`EcsTask` target），`subnetType: PUBLIC` + `assignPublicIp: true` + `fargate-sg`，container override 注入 `TRIGGER_TYPE=schedule`
- 另一條 ad-hoc 路徑由 EC2 web-trigger 呼叫；stack 輸出 `FargateClusterName` / `FargateTaskDefinitionFamily` / `FargateRunSubnetId`（public subnet A）/ `FargateRunSecurityGroupId`（fargate-sg）給 user data 透過 `Name` tag 反查
- CloudWatch log groups（Public/Internal Lambda、Fargate `/ecs/<task-family>`），retention 30 天，`removalPolicy: DESTROY`

### AlbStack
- 公網入口：`ApplicationLoadBalancer`（internet-facing），跨 public subnet A + B
- HTTP listener `albListenerPort`（預設 80）→ default action forward 到 target group
- target group：`TargetType.INSTANCE`，protocol HTTP、port `webTriggerPort`（預設 8090）；唯一 target 為目標 EC2 instance id
- **EC2 instance id 透過 SSM dynamic reference 取得**：`StringParameter.valueForStringParameter(naming.ssmPath("ec2", "instance-id"))`，避免 cross-stack export 在 EC2 replacement 時鎖住 ALB stack 更新
- health check：`GET /health`、200、interval 30s、timeout 5s、`healthyThresholdCount: 2` / `unhealthyThresholdCount: 3`、`deregistrationDelay: 10s`
- security group：`alb-sg`（在 NetworkStack 建立）；`albAllowedCidrs` 中每筆 CIDR 在 listener port 上開一條 inbound 規則（POC 預設 `["0.0.0.0/0"]`，prod 應收緊）
- stack output：`AlbDnsName`、`AlbArn`、`WebTriggerHealthUrl`、`WebTriggerCrawlUrl`

### ConfigStack
靜態 placeholder + 公開常數，共 7 個 SSM 參數。bucket name、EC2 IPv6 address、EC2 instance id 需要實際資源 token，**改由 DataAppStack 寫入**，避免 placeholder 流到下游。

- `/crawler/sandbox/db/host = unused`
- `/crawler/sandbox/db/port = 0`
- `/crawler/sandbox/db/username = unused`
- `/crawler/sandbox/db/password = unused`（一般 String，非 SecureString）
- `/crawler/sandbox/lambda/layer1-arn = unused`
- `/crawler/sandbox/aws/region = ap-east-2`
- `/crawler/sandbox/crawler/target-url = https://www.cbc.gov.tw/tw/lp-645-1.html`

DataAppStack 額外寫入 4 個：

- `/crawler/sandbox/s3/data-bucket`（從 `dataBucket.bucketName`）
- `/crawler/sandbox/s3/result-bucket`（從 `resultBucket.bucketName`）
- `/crawler/sandbox/ec2/ipv6`（從 `AwsCustomResource` describeInstances 回讀 IPv6 GUA）
- `/crawler/sandbox/ec2/instance-id`（從 `ec2Instance.instanceId`）

合計 11 個 SSM 參數，全部由 CDK 管理；無需手動 put。runtime 中：

- Public Lambda / Internal Lambda / Fargate / 目標 EC2 **不**呼叫 `ssm:GetParameter`（IAM 也沒給）。`/ec2/ipv6` 與 `/ec2/instance-id` 在 **synth 階段** 由 `StringParameter.valueForStringParameter` 解析為 CloudFormation dynamic reference（`{{resolve:ssm:...}}`），由 CFN 在 deploy 時展開後寫進 ALB target / Internal Lambda env

`/crawler/sandbox/ec2/private-ip` 從 sandbox 移除：Internal Lambda 改走 IPv6 GUA。若 UAT/Prod 仍用 IPv4，於那邊新增該 key（保持 sandbox 與 UAT/Prod 鍵集差異最小）。

## 目標 EC2 user data（內網 dual-stack callback server）

```bash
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
```

監聽 `[::]:8080` + `IPV6_V6ONLY=0`：單一 socket 同時接受 IPv4 與 IPv6 連線。EC2 user data 還會建一支 `[::]:8090` 的 web-trigger server（`POST /crawl` 用 AWS CLI 呼叫 ECS RunTask、`GET /health` 給 ALB target 健康檢查），完整版本見 `infra/lib/ec2/user-data.sh`，需要的 yum 套件僅 `amazon-cloudwatch-agent` + `awscli`（透過 dualstack S3 mirror 取得，走 IPv6 EOIGW）。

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

### Internal Lambda（內網 VPC dual-stack、IPv6 寫入 EC2）

```python
import os, json, urllib.request, boto3

EC2_IPV6 = os.environ["EC2_IPV6"]
EC2_PORT = os.environ.get("EC2_CALLBACK_PORT", "8080")

def lambda_handler(event, context):
    s3 = boto3.client("s3")
    processed = 0
    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        key = record["s3"]["object"]["key"]
        print(f"reading s3://{bucket}/{key}")
        obj = s3.get_object(Bucket=bucket, Key=key)
        body = obj["Body"].read()

        url = f"http://[{EC2_IPV6}]:{EC2_PORT}/result"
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

IPv6 literal 的 URL 格式：`http://[<addr>]:<port>/path`，方括號是 RFC 3986 強制要求；Python `urllib` 可正確處理。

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

| 流量 | 來源 | 目標 | proto / port | 規則 |
|---|---|---|---|---|
| Public Lambda → cbc.gov.tw | Public Lambda（無 VPC） | 公網 | IPv4 443 | AWS managed |
| Fargate → cbc.gov.tw | Fargate（public subnet A, Public IPv4） | 公網 | IPv4 443 | IGW |
| Public Lambda / Fargate → S3 | - | S3 | IPv4 443 | AWS managed / IGW |
| S3 trigger → Internal Lambda | S3 service | Internal Lambda | event | AWS event |
| Internal Lambda → S3 | Lambda（private） | S3 | IPv4 / IPv6 443 | **S3 Gateway Endpoint** |
| Internal Lambda → 目標 EC2 | Lambda（private） | EC2 IPv6 GUA | TCP 8080 | VPC 內路由，SG `lambda-vpc-sg` → `ec2-sg`（dual-stack via SG ref） |
| 公網 → ALB | 公網 client（受 `albAllowedCidrs` 限制） | ALB | TCP 80 | listener，SG `alb-sg` inbound |
| ALB → 目標 EC2 web-trigger | ALB ENI（public subnet A/B） | EC2 private IP | TCP 8090 | SG `alb-sg` → `ec2-sg` |
| 目標 EC2 → ECS RunTask / CloudWatch Logs / dnf | EC2（private） | AWS API endpoints | TCP 443 IPv6 | EOIGW（dualstack endpoint）；S3 走 Gateway Endpoint IPv4 |
| 目標 EC2 → DNS | EC2（private） | AmazonProvidedDNS `<vpc>.2` | UDP 53 | VPC resolver |
| 管理者 → 目標 EC2（除錯） | AWS API control plane | EICE → EC2（private） | TCP 22 | EICE，SG `eice-sg` → `ec2-sg` |

目標 EC2 SG（`ec2-sg`）：

- 不從外網直接開任何 port（inbound 沒有 0.0.0.0/0 或 ::/0 來源；公網流量必須經過 ALB）
- 接受的應用流量：`lambda-vpc-sg` 的 8080 callback、`alb-sg` 的 8090 web-trigger
- 接受的管理流量：`eice-sg` 的 22（走 EICE）
- outbound 僅限 DNS、HTTPS：IPv4 443 實際只到得了 S3 Gateway Endpoint（無 NAT），IPv6 443 走 EOIGW 到 AWS dualstack endpoints

「公網打不到 EC2，只有 ALB 與 VPC 內 SG ref 能進；EC2 outbound 只到 AWS service endpoints」是本 POC 的核心安全主張。部署後 `aws ec2 describe-security-groups --group-ids <ec2-sg>` 確認 inbound 只有 lambda-vpc-sg / alb-sg / eice-sg、outbound 只有 DNS + HTTPS。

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
- HTTPS / TLS / WAF / 認證授權（ALB 只跑 HTTP listener，無 ACM cert / Route53；ALB 入口無 auth，靠 `albAllowedCidrs` 限源）
- 反爬機制突破
- SSM Session Manager（沙盒刻意取消，改用 EICE 達成等價管理通道）
- 從外網 SSH 進 EC2（不對外開 SSH）
- NAT64 / DNS64（cbc.gov.tw IPv4-only 由 Fargate 直接 IPv4 處理）

## 沙盒觀察 EC2 的方式

目標 EC2 在 private subnet、無 NAT、無 Public IPv4，無法從外網直連。可用的觀察方式：

- **間接驗證**：Internal Lambda log 出現 `EC2 callback 200: {"saved": ...}` 表示 callback server 正常
- **EC2 console System Log**：EC2 → Actions → Monitor and troubleshoot → Get system log，可看 user data 執行輸出
- **EICE 登入**：`aws ec2-instance-connect ssh --instance-id <目標 EC2 id>`（要求本機 IAM 有 `ec2-instance-connect:OpenTunnel` 權限）。連線走 AWS API control plane → EICE ENI → EC2 私有 IPv4，全程不經公網

## 驗證 → UAT → Prod 銜接

1. EC2 user data 把 callback server 換成裝 Tomcat + 部署 ROOT.war；web-trigger 改為 Tomcat servlet 或 ALB → Tomcat
2. EC2 IAM 加 RDS / SSM SecureString 讀取權限
3. EC2 規格升 t3.large（UAT）/ t3.medium ×2（prod）
4. Internal Lambda 的 EC2 IP 改用 ALB 內部 DNS
5. 加 RDS 或 EC2 自架 MySQL（依環境）
6. Lambda 程式換真 crawler，掛 4 個 layer
7. Fargate Dockerfile 換 PDF 規格的 scrapy + crochet + openpyxl + pandas
8. SSM placeholder 換真實值（含 SecureString）
9. ALB 加 ACM cert + Route53 alias + WAF；改為 internal ALB（若搬到 prod 多層拓樸）；Interface VPC Endpoint、NAT 視 prod 拓樸決定
10. EBS data volume + snapshot lifecycle 加回（prod / UAT）

CDK 結構不變（5 個 stack），只是把 placeholder 換成真實 artifact、ALB 加上 cert / DNS / WAF。

## 對外曝露

POC 用 internet-facing ALB（HTTP listener，無 ACM cert / Route53）作為公網入口，僅靠 `albAllowedCidrs` 限源；驗證「公網 → ALB → 內網 EC2:8090 → ECS RunTask」鏈跑通即達標。UAT/Prod 沿用同一條 ALB 鏈，補上 ACM、Route53、WAF、IAM auth 等正式資安機制。其他 ingress 方案（API Gateway VPC Link、跨 VPC TGW、第三方 SaaS reverse proxy 等）均經評估後不採。
