# Sinopac Crawler 架構驗證環境 CDK 資源對照表

## 目的

把 PDF 中的爬蟲業務元件，對照到驗證環境（sandbox）實作。
本表用來確認 CDK 結構與 PDF 元件 1-to-1 對應，並標示哪些是真實實作、哪些是 placeholder。

## 對照表

| Logical Component | Source Evidence | Sandbox AWS Resource | CDK Stack | Subnet | Sandbox 行為 |
|---|---|---|---|---|---|
| 對外入口 | PDF 壹、二／三 | **建立** internet-facing ALB | AlbStack | public A + B（≥ 2 AZ） | HTTP listener:80 → instance target EC2:8090；無 ACM cert / Route53；`albAllowedCidrs` 限源 |
| 應用節點（目標） | PDF 壹、二／三 | EC2 t4g.micro | DataAppStack | **private** | dual-stack callback `[::]:8080` + web-trigger `[::]:8090`，取代 Tomcat |
| 應用節點對外 IP | PDF 壹、二／三 | 無 | - | - | 目標 EC2 無 EIP、無 Public IPv4；有 IPv6 GUA 但路由經 EOIGW 限為 outbound-only；公網流量必經 ALB |
| 內部 callback 接收端 | PDF 壹、二、9 | EC2:8080 Python BaseHTTPRequestHandler `[::]:8080` | DataAppStack | private | dual-stack listener，IPV6_V6ONLY=0 同時收 IPv4 / IPv6 |
| 內部 callback 落地 | PDF 壹、二、9 | EC2 `/tmp/internal-callback/<ts>.json` 檔案 | DataAppStack | private | 取代 DB 寫入 |
| Web-trigger 控制平面 | 自有設計 | EC2:8090 Python BaseHTTPRequestHandler `[::]:8090` + AWS CLI subprocess | DataAppStack | private | `POST /crawl` 呼叫 `ecs run-task`（dualstack endpoint via EOIGW）、`GET /health` 給 ALB 健康檢查 |
| 資料庫 | PDF 壹、二、三 | 無 | - | - | 不建任何資料庫元件 |
| Public subnet A | 自有設計 | VPC subnet 10.40.1.0/24 + IPv6 /64 | NetworkStack | public A | Fargate（runtime）+ ALB ENI |
| Public subnet B | ALB 強制 ≥ 2 AZ | VPC subnet 10.40.2.0/24（IPv4-only） | NetworkStack | public B | ALB ENI 第 2 AZ |
| Private subnet | 自有設計 | VPC subnet 10.40.10.0/24 + IPv6 /64 | NetworkStack | private | 目標 EC2、Internal Lambda、EICE |
| VPC IPv6 CIDR | 自有設計 | AWS-allocated `/56` | NetworkStack | - | `amazonProvidedIpv6CidrBlock: true`，免費 |
| IGW | 自有設計 | Internet Gateway | NetworkStack | - | Fargate IPv4 出網、ALB ENI v4 + v6 |
| Egress-Only IGW（EOIGW） | 自有設計 | Egress-Only Internet Gateway | NetworkStack | private route `::/0` | **免費**；private subnet IPv6 outbound（含 EC2 web-trigger 呼叫 AWS API）、阻擋所有 inbound |
| S3 Gateway Endpoint | 自有設計 | VPC Endpoint（Gateway） | NetworkStack | private route | **免費**，Internal Lambda 讀 S3、EC2 IPv4 443 走此路（無 NAT） |
| 目標 EC2 管理通道 | 自有設計 | EC2 Instance Connect Endpoint | NetworkStack | **private** | hourly $0；管理者 → AWS API → EICE → 目標 EC2:22，不經公網 |
| ALB SG | 自有設計 | `alb-sg` | NetworkStack | - | inbound `albListenerPort` from `albAllowedCidrs`；outbound `webTriggerPort` → ec2-sg |
| Data bucket | PDF 壹、二、5 | S3 bucket `crawler-sandbox-data-<accountId>` | DataAppStack | - | **真實寫入 raw HTML**（Public Lambda + Fargate） |
| Result bucket | PDF 壹、二、6 | S3 bucket `crawler-sandbox-exec-result-<accountId>` | DataAppStack | - | **真實寫入 result JSON**（Public Lambda + Fargate）；觸發 Internal Lambda |
| Public crawler execution | PDF 壹、二、4 | Lambda（Python 3.11） | ComputeCrawlerStack | **無 VPC** | **真實爬 cbc.gov.tw、外網**（IPv4-only 站點）；無排程，可手動 invoke |
| 排程觸發 | PDF 壹、二、4 | EventBridge `rate(1 day)` → ECS Fargate task | ComputeCrawlerStack | - | 已從 Lambda 排程改為直接 target ECS task；container override 注入 `TRIGGER_TYPE=schedule` |
| Ad-hoc 觸發 | 自有設計 | ALB → EC2 web-trigger → ECS RunTask | AlbStack + DataAppStack + ComputeCrawlerStack | public + private | `curl -XPOST http://<alb-dns>/crawl` 起 task，`TRIGGER_TYPE=manual` |
| Internal callback Lambda | PDF 壹、二、6-8 | Lambda（VPC dual-stack） | ComputeCrawlerStack | **private** | **真實 POST `http://[<EC2_IPV6>]:8080`，IPv6 內網**；`EC2_IPV6` 由 SSM dynamic reference 取得 |
| Lambda layer | PDF 貳、六 | 不建 | - | - | stdlib + 內建 boto3 |
| Container image store | PDF 貳、十二 | **CDK bootstrap asset repository**（非本 stack 自建） | bootstrap | - | DockerImageAsset 推到 `cdk-hnb659fds-container-assets-<account>-<region>`；`cdk destroy` 不會刪 image |
| Container crawler runtime | PDF 貳、十四 | ECS Fargate task | ComputeCrawlerStack | **public A（auto-assign Public IPv4 + IPv6）** | **真實爬 cbc.gov.tw，IPv4 出網**；raw → data-bucket、result → result-bucket（分流） |
| 觀測性 | PDF 捌 | CloudWatch log groups + CloudWatch Agent | DataAppStack / ComputeCrawlerStack | - | 30 天 retention；EC2 web log 走 dualstack endpoint via EOIGW |
| 共用設定（靜態 placeholder） | 自有設計 | SSM Parameter Store × 7 | ConfigStack | - | placeholder + 公開常數，crawler URL 真值 |
| 共用設定（資源 token 回填） | 自有設計 | SSM Parameter Store × 4 | DataAppStack | - | bucket name × 2、ec2 IPv6、ec2 instance id；下游 stack 透過 SSM dynamic reference 解耦 cross-stack export |
| Route53 / ACM | - | 不建 | - | - | sandbox ALB 只跑 HTTP listener，無 HTTPS / DNS |
| Interface VPC Endpoint | PDF 貳、十五 | 不建 | - | - | 不建（省成本） |
| NAT Gateway | 隱含於 prod | 不建 | - | - | 不建（Fargate 走 IGW IPv4；內網 Lambda + EC2 走 S3 Gateway Endpoint + EOIGW） |
| NAT64 | 自有設計 | 不建 | - | - | 唯一 IPv4-only 目標由 Fargate / Public Lambda 直接 IPv4 處理 |
| Secrets Manager | 自有改進 | 不適用 | - | - | POC 無 secret；UAT/Prod ALB ACM / RDS 階段才需要 |
| RDS | PDF 貳、二 | 不適用 | - | - | sandbox 不需資料庫 |
| EBS Snapshot | PDF 貳、十一（隱含） | 不適用 | - | - | **明確不做** |
| EC2 SSM Session Manager | PDF 隱含 | 不適用 | - | - | 刻意放棄；管理通道改由 EICE 達成等價效果 |

## 真實 vs Placeholder

| 元件 | 真實實作 | Placeholder |
|---|---|---|
| 目標 EC2 | ✓（t4g.micro 在 private subnet，dual-stack） | user data 用 callback + web-trigger 取代 Tomcat |
| 目標 EC2 dual-stack callback server | ✓（Python stdlib，listen `[::]:8080`） | 取代 Tomcat ROOT.war |
| 目標 EC2 dual-stack web-trigger server | ✓（Python stdlib，listen `[::]:8090`，POST /crawl 呼叫 ECS RunTask） | 取代 Tomcat servlet 對外 API |
| EC2 CloudWatch Agent | ✓（`/var/log/crawler-web.log` → `/app/crawler-sandbox-web` log group，dualstack endpoint via EOIGW） | - |
| EC2 Instance Connect Endpoint | ✓（管理通道） | 取代 SSM Session Manager（避免 Interface VPC Endpoint 成本） |
| EC2 內部 callback 落地 | ✓（檔案寫 `/tmp/...`） | 取代 DB 寫入 |
| VPC dual-stack（IPv4 /16 + IPv6 /56） | ✓（public A + private dual-stack；public B IPv4-only） | - |
| Egress-Only IGW | ✓（免費） | - |
| S3 Gateway Endpoint | ✓ | - |
| S3 bucket（data + result，分流） | ✓（raw → data、result → result） | - |
| Public Lambda | ✓（爬 cbc.gov.tw） | 無排程，僅 smoke test |
| Internal Lambda（VPC dual-stack） | ✓（讀 S3 + POST `http://[ipv6]:8080`） | `EC2_IPV6` 透過 SSM dynamic reference 取得 |
| EventBridge schedule | ✓（target = ECS Fargate task，已取代 Lambda 排程） | - |
| Application Load Balancer（internet-facing） | ✓（HTTP listener:80 → instance target EC2:8090） | 無 ACM cert / Route53 / WAF |
| ALB target group | ✓（`TargetType.INSTANCE`，instance id 透過 SSM dynamic reference） | - |
| ALB SG (`alb-sg`) | ✓（inbound `albAllowedCidrs`、outbound → ec2-sg） | POC `albAllowedCidrs=["0.0.0.0/0"]`，prod 應收緊 |
| Docker image（推到 CDK bootstrap asset repo） | ✓（自 build push） | 業務用 ECR repo 不在本 stack 建立 |
| Fargate task | ✓（cluster + task definition）；雙觸發路徑 | 排程：EventBridge 直接 RunTask；ad-hoc：EC2 web-trigger via ALB |
| CloudWatch log group | ✓（Lambda × 2、Fargate、EC2 web 共 4 個） | - |
| SSM target URL | ✓ | - |
| SSM ec2/instance-id + ec2/ipv6 | ✓（解耦 cross-stack export） | - |
| SSM 其他項目 | - | 全 placeholder |

## 驗證鏈路

```
[排程鏈]
EventBridge rate(1 day) -> ECS Fargate task (public A, assignPublicIp=ENABLED + IPv6)
            -> 抓 cbc.gov.tw（IPv4 出網）
            -> PUT data-bucket / raw HTML
            -> PUT result-bucket / result JSON (觸發 trigger，TRIGGER_TYPE=schedule)

[smoke test 鏈]
Manual aws lambda invoke -> Public Lambda (外網, 無 VPC, IPv4 出網)
            -> 抓 cbc.gov.tw
            -> PUT data-bucket / cbc/<ts>.html
            -> PUT result-bucket / cbc/<ts>.result.json (觸發 trigger)

[公網入口鏈]
公網 client -> ALB (public A + B, HTTP :80)
            -> instance target EC2:8090 (private)
            -> EC2 web-trigger /crawl
            -> AWS CLI ecs run-task (dualstack endpoint via EOIGW)
            -> Fargate 同上

[callback 鏈]
S3 result-bucket ObjectCreated:Put -> Internal Lambda (private, VPC dual-stack)
            -> 透過 S3 Gateway Endpoint 讀回 result JSON
            -> POST 到 http://[<目標 EC2 IPv6 GUA>]:8080/result（VPC 內 IPv6）
            -> 目標 EC2 callback server 寫檔 /tmp/internal-callback/<ts>.json
            -> EC2 回 200 JSON
            -> Internal Lambda log 出 "EC2 callback 200: ..."
```

ad-hoc 觸發範例：

```
curl -XPOST http://<AlbDnsName>/crawl \
  -H 'Content-Type: application/json' \
  -H 'X-Requested-By: alice' \
  -d '{"jobId":"manual-001"}'
```

debug 用 run-task（從 stack output 帶 `FargateRunSubnetId` / `FargateRunSecurityGroupId`，`assignPublicIp=ENABLED` 由命令帶入）：

```
aws ecs run-task \
  --cluster crawler-sandbox-cluster \
  --task-definition crawler-sandbox-fargate-task \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$FargateRunSubnetId],securityGroups=[$FargateRunSecurityGroupId],assignPublicIp=ENABLED}"
```

## 驗證重點

- 「外網 → S3」：Public Lambda 與 Fargate 都有，✓；Fargate 同時寫入 data-bucket + result-bucket
- 「S3 trigger Lambda」：result-bucket → Internal Lambda，✓
- 「Lambda 寫入內網 EC2 檔案（IPv6）」：Internal Lambda → `http://[ipv6]:8080` → 寫檔，✓
- 「目標 EC2 在內網」：private subnet、無 Public IPv4、無 EIP、有 IPv6 GUA、ec2-sg outbound 限 DNS + 443（IPv4 走 S3 GW、IPv6 走 EOIGW），✓
- 「公網 → ALB → 內網 EC2」：ALB internet-facing → instance target → EC2:8090 web-trigger → ECS RunTask，✓
- 「ECS 排程取代 Lambda 排程」：EventBridge `daily-trigger` target = ECS Fargate task，✓
- 「跨 stack 解耦」：ALB target / Internal Lambda env 透過 SSM dynamic reference 取 EC2 屬性，EC2 replacement 不會鎖住下游 stack，✓

## 與其他環境的對應

| 元件 | Sandbox | UAT | Prod |
|---|---|---|---|
| 網路協定 | **dual-stack，IPv6 為主** | 視 UAT 決策（預設 IPv4） | IPv4-only（PDF 既有） |
| 目標 EC2 placement | private subnet | public subnet（PDF UAT） | private subnet |
| 目標 EC2 數量 / 規格 | 1 × t4g.micro | 1 × t3.large | 2 × t3.medium |
| 目標 EC2 對外 IP | 無 Public IPv4 / 無 EIP / 有 IPv6 GUA | EIP | 透過 ALB |
| 目標 EC2 callback listener | `[::]:8080`（dual-stack） | `0.0.0.0:8080`（IPv4） | `0.0.0.0:8080`（ALB target） |
| 目標 EC2 web-trigger listener | `[::]:8090`（dual-stack，呼叫 ECS RunTask） | Tomcat servlet | Tomcat servlet（ALB target） |
| MySQL | 無 | EC2 自架 | RDS db.m6g.xlarge |
| Tomcat | 無（callback + web-trigger 取代） | 安裝、跑 ROOT.war | 安裝、跑 ROOT.war |
| 對外 ingress | **internet-facing ALB（HTTP only，無 cert / DNS）** | 無（內部測試） | ALB + ACM + Route53 + WAF |
| ALB | 1 個（HTTP listener:80） | 無 | 1 個（HTTPS:443） |
| ALB SG `albAllowedCidrs` | `["0.0.0.0/0"]`（POC） | - | 收緊到辦公室出口 IP / 信任來源 |
| Lambda code | 真實 cbc 樣本 | 真 crawler | 真 crawler |
| Lambda layer | 無 | 4 個 | 4 個 |
| Internal Lambda VPC | private subnet（dual-stack） | private subnet | private subnet |
| Internal Lambda → EC2 | IPv6 GUA | IPv4 私有 IP（從 SSM 讀 ALB 內部 DNS） | ALB 內部 DNS |
| Fargate placement | public subnet A | private subnet（PDF prod） | private subnet |
| Fargate image | 自 build python+boto3 | 真 ECR image | 真 ECR image |
| Fargate 觸發 | EventBridge 排程 + EC2 web-trigger ad-hoc | EventBridge / SQS | EventBridge / SQS |
| Fargate 寫入 | data + result bucket（分流） | RDS + S3 | RDS + S3 |
| 內外網 subnet | 2 public + 1 private（A dual-stack、B IPv4-only、private dual-stack；2 AZ） | 1 + 1 | 2 + 2 + 2 |
| S3 Gateway Endpoint | 有 | 有 | 有 |
| Egress-Only IGW | **有 1 個** | 否 | 否 |
| Interface VPC Endpoint | 無 | 無 | 有（ecr.dkr、ecr.api、logs） |
| EC2 Instance Connect Endpoint | **有 1 個** | 視 UAT 決策 | 通常用 SSM 三件套 |
| NAT Gateway | 無 | 無 | 有 |
| EBS data volume | 無 | 50 GiB | 200 GiB |
| EBS Snapshot | 無 | 14 份 / 日備 | RDS 自動 |
| Stack 數量 | **5** | 4 | 7 |

## 使用方式

- 此表用來核對「CDK synth 出的資源」與「PDF 預期元件 + 用戶補充需求」是否對齊
- sandbox 部署完，逐列檢查 AWS console
- 重點驗證：EC2 無 Public IP、Internal Lambda log 出現 `EC2 callback 200`、`curl http://<alb-dns>/health` 回 200、`curl -XPOST .../crawl` 回 202 並起 Fargate
- UAT / prod 推進時，把「Sandbox 行為」欄替換為實際應用
