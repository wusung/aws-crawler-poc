# Sinopac Crawler 架構驗證環境 CDK 資源對照表

## 目的

把 PDF 中的爬蟲業務元件，對照到驗證環境（sandbox）實作。
本表用來確認 CDK 結構與 PDF 元件 1-to-1 對應，並標示哪些是真實實作、哪些是 placeholder。

## 對照表

| Logical Component | Source Evidence | Sandbox AWS Resource | CDK Stack | Subnet | Sandbox 行為 |
|---|---|---|---|---|---|
| 對外入口 | PDF 壹、二／三 | **不建** | - | - | POC 不對外曝露；UAT/Prod 用 ALB |
| 應用節點（目標） | PDF 壹、二／三 | EC2 t4g.micro | DataAppStack | **private** | dual-stack callback HTTP server，listen `[::]:8080` 取代 Tomcat |
| 應用節點對外 IP | PDF 壹、二／三 | 無 | - | - | 目標 EC2 無 EIP、無 Public IPv4；有 IPv6 GUA 但路由經 EOIGW 限為 outbound-only |
| 內部 callback 接收端 | PDF 壹、二、9 | EC2:8080 Python BaseHTTPRequestHandler `[::]:8080` | DataAppStack | private | dual-stack listener，IPV6_V6ONLY=0 同時收 IPv4 / IPv6 |
| 內部 callback 落地 | PDF 壹、二、9 | EC2 `/tmp/internal-callback/<ts>.json` 檔案 | DataAppStack | private | 取代 DB 寫入 |
| 資料庫 | PDF 壹、二、三 | 無 | - | - | 不建任何資料庫元件 |
| Public subnet | 自有設計 | VPC subnet 10.40.1.0/24 + IPv6 /64 | NetworkStack | public | Fargate |
| Private subnet | 自有設計 | VPC subnet 10.40.10.0/24 + IPv6 /64 | NetworkStack | private | 目標 EC2、Internal Lambda |
| VPC IPv6 CIDR | 自有設計 | AWS-allocated `/56` | NetworkStack | - | `amazonProvidedIpv6CidrBlock: true`，免費 |
| IGW | 自有設計 | Internet Gateway | NetworkStack | - | Fargate IPv4 出網爬 cbc.gov.tw |
| Egress-Only IGW（EOIGW） | 自有設計 | Egress-Only Internet Gateway | NetworkStack | private route `::/0` | **免費**；private subnet IPv6 outbound、阻擋所有 inbound |
| S3 Gateway Endpoint | 自有設計 | VPC Endpoint（Gateway） | NetworkStack | private route | **免費**，Internal Lambda 讀 S3 走此路 |
| 目標 EC2 管理通道 | 自有設計 | EC2 Instance Connect Endpoint | NetworkStack | **private** | hourly $0；管理者 → AWS API → EICE → 目標 EC2:22，不經公網 |
| Crawler file bucket | PDF 壹、二、5 | S3 bucket | DataAppStack | - | **真實寫入 cbc HTML（外網 + Fargate）** |
| Exec result bucket | PDF 壹、二、6 | S3 bucket | DataAppStack | - | **真實寫入 result JSON（外網），觸發 internal Lambda** |
| Public crawler execution | PDF 壹、二、4 | Lambda（Python 3.11） | ComputeCrawlerStack | **無 VPC** | **真實爬 cbc.gov.tw、外網**（IPv4-only 站點） |
| 排程觸發 | PDF 壹、二、4 | EventBridge `rate(1 day)` | ComputeCrawlerStack | - | 取代 Tomcat 平台呼叫 |
| Internal callback Lambda | PDF 壹、二、6-8 | Lambda（VPC dual-stack） | ComputeCrawlerStack | **private** | **真實 POST `http://[<EC2_IPV6>]:8080`，IPv6 內網** |
| Lambda layer | PDF 貳、六 | 不建 | - | - | stdlib + 內建 boto3 |
| Container image store | PDF 貳、十二 | **CDK bootstrap asset repository**（非本 stack 自建） | bootstrap | - | DockerImageAsset 推到 `cdk-hnb659fds-container-assets-<account>-<region>`；`cdk destroy` 不會刪 image |
| Container crawler runtime | PDF 貳、十四 | ECS Fargate task | ComputeCrawlerStack | **public（auto-assign Public IPv4 + IPv6）** | **真實爬 cbc.gov.tw，IPv4 出網（cbc.gov.tw IPv4-only）** |
| 觀測性 | PDF 捌 | CloudWatch log groups | DataAppStack / ComputeCrawlerStack | - | 30 天 retention |
| 共用設定（靜態 placeholder） | 自有設計 | SSM Parameter Store × 7 | ConfigStack | - | placeholder + 公開常數，crawler URL 真值 |
| 共用設定（資源 token 回填） | 自有設計 | SSM Parameter Store × 3 | DataAppStack | - | bucket name × 2、ec2 IPv6；不在 ConfigStack |
| ALB | PDF 壹、二、十一 | 不建 | - | - | UAT/Prod 才引入；POC 不模擬對外 ingress |
| Route53 / ACM | - | 不建 | - | - | POC 無對外 HTTPS |
| Interface VPC Endpoint | PDF 貳、十五 | 不建 | - | - | 不建（省成本） |
| NAT Gateway | 隱含於 prod | 不建 | - | - | 不建（Fargate 走 IGW IPv4；內網 Lambda 走 S3 Gateway Endpoint；目標 EC2 不需外連） |
| NAT64 | 自有設計 | 不建 | - | - | 唯一 IPv4-only 目標由 Fargate / Public Lambda 直接 IPv4 處理 |
| Secrets Manager | 自有改進 | 不適用 | - | - | POC 無 secret；UAT/Prod ALB / RDS 階段才需要 |
| RDS | PDF 貳、二 | 不適用 | - | - | sandbox 不需資料庫 |
| EBS Snapshot | PDF 貳、十一（隱含） | 不適用 | - | - | **明確不做** |
| EC2 SSM Session Manager | PDF 隱含 | 不適用 | - | - | 刻意放棄；管理通道改由 EICE 達成等價效果 |

## 真實 vs Placeholder

| 元件 | 真實實作 | Placeholder |
|---|---|---|
| 目標 EC2 | ✓（t4g.micro 在 private subnet，dual-stack） | user data 用 callback server 取代 Tomcat |
| 目標 EC2 dual-stack callback HTTP server | ✓（Python stdlib，listen `[::]:8080`） | 取代 Tomcat ROOT.war |
| EC2 Instance Connect Endpoint | ✓（管理通道） | 取代 SSM Session Manager（避免 Interface VPC Endpoint 成本） |
| EC2 內部 callback 落地 | ✓（檔案寫 `/tmp/...`） | 取代 DB 寫入 |
| VPC dual-stack（IPv4 /16 + IPv6 /56） | ✓ | - |
| Egress-Only IGW | ✓（免費） | - |
| S3 Gateway Endpoint | ✓ | - |
| S3 bucket | ✓ | - |
| Public Lambda | ✓（爬 cbc.gov.tw） | - |
| Internal Lambda（VPC dual-stack） | ✓（讀 S3 + POST `http://[ipv6]:8080`） | - |
| EventBridge schedule | ✓ | - |
| Docker image（推到 CDK bootstrap asset repo） | ✓（自 build push） | 業務用 ECR repo 不在本 stack 建立 |
| Fargate task | ✓（cluster + task definition） | 沒 FargateService、沒 EventBridge 排程；執行靠人工 `aws ecs run-task` 帶 stack output 的 subnet/sg/assignPublicIp |
| CloudWatch log group | ✓ | - |
| SSM target URL | ✓ | - |
| SSM 其他項目 | - | 全 placeholder |

## 驗證鏈路

```
EventBridge -> Public Lambda (外網, 無 VPC, IPv4 出網)
            -> 抓 cbc.gov.tw（IPv4-only 站點）
            -> PUT S3 crawler bucket / cbc/<ts>.html
            -> PUT S3 exec-result bucket / cbc/<ts>.result.json (觸發 trigger)

S3 ObjectCreated:Put -> Internal Lambda (內網, private subnet, VPC dual-stack)
            -> 透過 S3 Gateway Endpoint 讀回 result JSON
            -> POST 到 http://[<目標 EC2 IPv6 GUA>]:8080/result（VPC 內 IPv6）
            -> 目標 EC2 dual-stack callback server 寫檔 /tmp/internal-callback/<ts>.json
            -> EC2 回 200 JSON
            -> Internal Lambda log 出 "EC2 callback 200: ..."

Manual aws ecs run-task -> Fargate (public subnet, assignPublicIp=ENABLED + IPv6)
            -> 抓 cbc.gov.tw（IPv4 出網）
            -> PUT S3 crawler bucket / cbc/<ts>.fargate.html
```

run-task 的 `subnets` / `securityGroups` / `assignPublicIp` 不存在 task definition 中，須由執行人從 stack output 帶入：

```
aws ecs run-task \
  --cluster crawler-sandbox-cluster \
  --task-definition crawler-sandbox-fargate-task \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$FargateRunSubnetId],securityGroups=[$FargateRunSecurityGroupId],assignPublicIp=ENABLED}"
```

## 驗證重點

- 「外網 → S3」：Public Lambda 與 Fargate 都有，✓
- 「S3 trigger Lambda」：exec-result bucket → Internal Lambda，✓
- 「Lambda 寫入內網 EC2 檔案（IPv6）」：Internal Lambda → `http://[ipv6]:8080` → 寫檔，✓
- 「目標 EC2 在內網」：private subnet、無 Public IPv4、無 EIP、有 IPv6 GUA（限 outbound via EOIGW，但 SG outbound none 實際無流量），✓

## 與其他環境的對應

| 元件 | Sandbox | UAT | Prod |
|---|---|---|---|
| 網路協定 | **dual-stack，IPv6 為主** | 視 UAT 決策（預設 IPv4） | IPv4-only（PDF 既有） |
| 目標 EC2 placement | private subnet | public subnet（PDF UAT） | private subnet |
| 目標 EC2 數量 / 規格 | 1 × t4g.micro | 1 × t3.large | 2 × t3.medium |
| 目標 EC2 對外 IP | 無 Public IPv4 / 無 EIP / 有 IPv6 GUA | EIP | 透過 ALB |
| 目標 EC2 callback listener | `[::]:8080`（dual-stack） | `0.0.0.0:8080`（IPv4） | `0.0.0.0:8080`（ALB target） |
| MySQL | 無 | EC2 自架 | RDS db.m6g.xlarge |
| Tomcat | 無（callback server 取代） | 安裝、跑 ROOT.war | 安裝、跑 ROOT.war |
| 對外 ingress | **不模擬** | 無（內部測試） | ALB + ACM + Route53 |
| ALB | 無 | 無 | 有 |
| Lambda code | 真實 cbc 樣本 | 真 crawler | 真 crawler |
| Lambda layer | 無 | 4 個 | 4 個 |
| Internal Lambda VPC | private subnet（dual-stack） | private subnet | private subnet |
| Internal Lambda → EC2 | IPv6 GUA | IPv4 私有 IP（從 SSM 讀 ALB 內部 DNS） | ALB 內部 DNS |
| Fargate placement | public subnet | private subnet（PDF prod） | private subnet |
| Fargate image | 自 build python+boto3 | 真 ECR image | 真 ECR image |
| 內外網 subnet | 1 + 1（dual-stack，單 AZ） | 1 + 1 | 2 + 2 + 2 |
| S3 Gateway Endpoint | 有 | 有 | 有 |
| Egress-Only IGW | **有 1 個** | 否 | 否 |
| Interface VPC Endpoint | 無 | 無 | 有（ecr.dkr、ecr.api、logs） |
| EC2 Instance Connect Endpoint | **有 1 個** | 視 UAT 決策 | 通常用 SSM 三件套 |
| NAT Gateway | 無 | 無 | 有 |
| EBS data volume | 無 | 50 GiB | 200 GiB |
| EBS Snapshot | 無 | 14 份 / 日備 | RDS 自動 |
| Stack 數量 | **4** | 4 | 7 |

## 使用方式

- 此表用來核對「CDK synth 出的資源」與「PDF 預期元件 + 用戶補充需求」是否對齊
- sandbox 部署完，逐列檢查 AWS console
- 重點驗證：EC2 無 Public IP、Internal Lambda log 出現 `EC2 callback 200`
- UAT / prod 推進時，把「Sandbox 行為」欄替換為實際應用
