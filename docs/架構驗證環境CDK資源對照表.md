# Sinopac Crawler 架構驗證環境 CDK 資源對照表

## 目的

把 PDF 中的爬蟲業務元件，對照到驗證環境（sandbox）實作。
本表用來確認 CDK 結構與 PDF 元件 1-to-1 對應，並標示哪些是真實實作、哪些是 placeholder。

## 對照表

| Logical Component | Source Evidence | Sandbox AWS Resource | CDK Stack | Subnet | Sandbox 行為 |
|---|---|---|---|---|---|
| 對外入口 | PDF 壹、二／三 | 不適用 | - | - | sandbox 無對外服務 |
| 應用節點 | PDF 壹、二／三 | EC2 t4g.nano | DataAppStack | **private** | callback HTTP server 取代 Tomcat |
| 應用節點對外 IP | PDF 壹、二／三 | 無 | - | - | EC2 無 EIP、無 Public IP（內網） |
| 內部 callback 接收端 | PDF 壹、二、9 | EC2:8080 Python BaseHTTPRequestHandler | DataAppStack | private | 取代 Tomcat ROOT.war 內部 API |
| 內部 callback 落地 | PDF 壹、二、9 | EC2 `/tmp/internal-callback/<ts>.json` 檔案 | DataAppStack | private | 取代 DB 寫入 |
| 資料庫 | PDF 壹、二、三 | 無 | - | - | 不建任何資料庫元件 |
| Public subnet | 自有設計 | VPC subnet 10.40.1.0/24 | NetworkStack | public | Fargate 用 |
| Private subnet | 自有設計 | VPC subnet 10.40.10.0/24 | NetworkStack | private | EC2、Internal Lambda 用 |
| IGW | 自有設計 | Internet Gateway | NetworkStack | - | Fargate 出公網 |
| S3 Gateway Endpoint | 自有設計 | VPC Endpoint（Gateway） | NetworkStack | private route | **免費**，Internal Lambda 讀 S3 走此路 |
| Crawler file bucket | PDF 壹、二、5 | S3 bucket | DataAppStack | - | **真實寫入 cbc HTML（外網 + Fargate）** |
| Exec result bucket | PDF 壹、二、6 | S3 bucket | DataAppStack | - | **真實寫入 result JSON（外網），觸發 internal Lambda** |
| Public crawler execution | PDF 壹、二、4 | Lambda（Python 3.11） | ComputeCrawlerStack | **無 VPC** | **真實爬 cbc.gov.tw、外網** |
| 排程觸發 | PDF 壹、二、4 | EventBridge `rate(1 day)` | ComputeCrawlerStack | - | 取代 Tomcat 平台呼叫 |
| Internal callback Lambda | PDF 壹、二、6-8 | Lambda（VPC 內） | ComputeCrawlerStack | **private** | **真實 POST EC2:8080，內網** |
| Lambda layer | PDF 貳、六 | 不建 | - | - | stdlib + 內建 boto3 |
| Container image store | PDF 貳、十二 | **CDK bootstrap asset repository**（非本 stack 自建） | bootstrap | - | DockerImageAsset 推到 `cdk-hnb659fds-container-assets-<account>-<region>`；`cdk destroy` 不會刪 image |
| Container crawler runtime | PDF 貳、十四 | ECS Fargate task | ComputeCrawlerStack | **public（公開 IP）** | **真實爬 cbc.gov.tw，外網** |
| 觀測性 | PDF 捌 | CloudWatch log groups | DataAppStack / ComputeCrawlerStack | - | 1 天 retention |
| 共用設定（靜態 placeholder） | 自有設計 | SSM Parameter Store × 7 | ConfigStack | - | placeholder + 公開常數，crawler URL 真值 |
| 共用設定（資源 token 回填） | 自有設計 | SSM Parameter Store × 3 | DataAppStack | - | bucket name × 2、ec2 private-ip；不在 ConfigStack |
| 對外網域 | PDF 壹、二 | 不適用 | - | - | 內網 sandbox 無網域 |
| ALB | PDF 壹、二、十一 | 不適用 | - | - | 不建 |
| Route53 / ACM | - | 不適用 | - | - | 不建 |
| Interface VPC Endpoint | PDF 貳、十五 | 不適用 | - | - | 不建（省成本） |
| NAT Gateway | 隱含於 prod | 不適用 | - | - | 不建（Fargate 在 public 直接 IGW；內網 Lambda 走 S3 Gateway Endpoint；EC2 不需外連） |
| Secrets Manager | 自有改進 | 不適用 | - | - | sandbox 無敏感值 |
| RDS | PDF 貳、二 | 不適用 | - | - | sandbox 不需資料庫 |
| EBS Snapshot | PDF 貳、十一（隱含） | 不適用 | - | - | **明確不做** |
| EC2 SSM Session Manager | PDF 隱含 | 不適用 | - | - | private subnet 無 NAT、無 SSM Endpoint，刻意放棄 |

## 真實 vs Placeholder

| 元件 | 真實實作 | Placeholder |
|---|---|---|
| EC2 | ✓（t4g.nano 在 private subnet） | user data 用 callback server 取代 Tomcat |
| EC2 callback HTTP server | ✓（Python stdlib） | 取代 Tomcat ROOT.war |
| EC2 內部 callback 落地 | ✓（檔案寫 `/tmp/...`） | 取代 DB 寫入 |
| VPC + 內外網 subnet | ✓ | - |
| S3 Gateway Endpoint | ✓ | - |
| S3 bucket | ✓ | - |
| Public Lambda | ✓（爬 cbc.gov.tw） | - |
| Internal Lambda | ✓（讀 S3 + POST EC2） | - |
| EventBridge schedule | ✓ | - |
| Docker image（推到 CDK bootstrap asset repo） | ✓（自 build push） | 業務用 ECR repo 不在本 stack 建立 |
| Fargate task | ✓（cluster + task definition） | 沒 FargateService、沒 EventBridge 排程；執行靠人工 `aws ecs run-task` 帶 stack output 的 subnet/sg/assignPublicIp |
| CloudWatch log group | ✓ | - |
| SSM target URL | ✓ | - |
| SSM 其他項目 | - | 全 placeholder |

## 驗證鏈路

```
EventBridge -> Public Lambda (外網, 無 VPC)
            -> 抓 cbc.gov.tw
            -> PUT S3 crawler bucket / cbc/<ts>.html
            -> PUT S3 exec-result bucket / cbc/<ts>.result.json (觸發 trigger)
            
S3 ObjectCreated:Put -> Internal Lambda (內網, private subnet)
            -> 透過 S3 Gateway Endpoint 讀回 result JSON
            -> POST 到 EC2 (內網, private subnet) :8080/result
            -> EC2 callback server 寫檔 /tmp/internal-callback/<ts>.json
            -> EC2 回 200 JSON
            -> Internal Lambda log 出 "EC2 callback 200: ..."

Manual aws ecs run-task -> Fargate (public subnet, assignPublicIp=ENABLED 由 run-task 命令帶入)
            -> 抓 cbc.gov.tw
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
- 「Lambda 寫入內網 EC2 檔案」：Internal Lambda → EC2:8080 → 寫檔，✓
- 「EC2 在內網」：private subnet、無 Public IP、無 EIP，✓

## 與其他環境的對應

| 元件 | Sandbox | UAT | Prod |
|---|---|---|---|
| EC2 placement | private subnet | public subnet（PDF UAT） | private subnet |
| EC2 數量 / 規格 | 1 × t4g.nano | 1 × t3.large | 2 × t3.medium |
| EC2 對外 IP | 無 | EIP | 透過 ALB |
| MySQL | 無 | EC2 自架 | RDS db.m6g.xlarge |
| Tomcat | 無（callback server 取代） | 安裝、跑 ROOT.war | 安裝、跑 ROOT.war |
| ALB | 無 | 無 | 有 |
| Lambda code | 真實 cbc 樣本 | 真 crawler | 真 crawler |
| Lambda layer | 無 | 4 個 | 4 個 |
| Internal Lambda VPC | private subnet | private subnet | private subnet |
| Fargate placement | public subnet | private subnet（PDF prod） | private subnet |
| Fargate image | 自 build python+boto3 | 真 ECR image | 真 ECR image |
| 內外網 subnet | 1 + 1 | 1 + 1 | 2 + 2 + 2 |
| S3 Gateway Endpoint | 有 | 有 | 有 |
| Interface VPC Endpoint | 無 | 無 | 有（ecr.dkr、ecr.api、logs） |
| NAT Gateway | 無 | 無 | 有 |
| EBS data volume | 無 | 50 GiB | 200 GiB |
| EBS Snapshot | 無 | 14 份 / 日備 | RDS 自動 |
| Stack 數量 | 4 | 4 | 7 |

## 使用方式

- 此表用來核對「CDK synth 出的資源」與「PDF 預期元件 + 用戶補充需求」是否對齊
- sandbox 部署完，逐列檢查 AWS console
- 重點驗證：EC2 無 Public IP、Internal Lambda log 出現 `EC2 callback 200`
- UAT / prod 推進時，把「Sandbox 行為」欄替換為實際應用
