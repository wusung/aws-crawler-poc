# Sinopac Crawler 架構驗證環境 CDK 實作計畫

**Goal:** 用 AWS CDK（TypeScript）建立 sandbox 環境，CDK 結構與 UAT/prod 一致：

- EC2 t4g.nano 在 **private subnet**，user data 啟動 Python stdlib HTTP callback server
- Public Lambda 跑真實 cbc.gov.tw 樣本爬蟲，寫 S3
- S3 trigger 觸發 Internal Lambda（private subnet 內）
- Internal Lambda HTTP POST 到 EC2 私有 IP:8080，EC2 把 body 寫到 `/tmp/internal-callback/<ts>.json`
- Fargate 跑同樣樣本爬蟲（在 public subnet）
- VPC 含 public + private subnet（內外網保留）+ S3 Gateway Endpoint（免費）
- 不做 EBS snapshot、不建 NAT、不建 Interface Endpoint

**Tech Stack:** AWS CDK v2 (TypeScript)、Amazon Linux 2023 ARM、Lambda Python 3.11 inline、ECS Fargate + 自 build python:3.11-slim image、S3、SSM Parameter Store、EventBridge。

## File Structure

### Files To Create

- `infra/bin/app.ts`
- `infra/lib/stacks/network-stack.ts`
- `infra/lib/stacks/data-app-stack.ts`
- `infra/lib/stacks/compute-crawler-stack.ts`
- `infra/lib/stacks/config-stack.ts`
- `infra/lib/lambda/public-crawler/index.py`
- `infra/lib/lambda/internal-callback/index.py`
- `infra/lib/ec2/user-data.sh`（產出 callback server + systemd unit）
- `infra/lib/fargate/Dockerfile`
- `infra/lib/fargate/main.py`
- `infra/lib/config/env-config.ts`
- `infra/lib/config/naming.ts`

## CDK Project Bootstrap

1. 建 `infra/`
2. `npm init -y`、安裝 `aws-cdk-lib`、`constructs`、`typescript`、`ts-node`、`@types/node`
3. `cdk init app --language typescript`
4. 在 target account / region 跑 `cdk bootstrap`
5. 確認本機 Docker daemon 可用

## Implementation Sequence

1. ConfigStack
2. NetworkStack
3. DataAppStack
4. ComputeCrawlerStack

## 預期 Validation Checklist（部署後手動執行）

> 以下項目目前**僅為預期驗證步驟**，repo 尚無自動化驗證腳本或實測紀錄；部署後需逐項手動跑並回填結果。

- [ ] `cdk deploy --all` 成功，4 stack `CREATE_COMPLETE`
- [ ] EC2 `running`、**Public IP 為 None**、有 Private IP（驗證在內網）
- [ ] EC2 console 看 System Log，確認 user data `validation ok` 寫入 `/tmp/ready` 與 `callback.service` 啟用成功
- [ ] `aws lambda invoke --function-name crawler-sandbox-public-lambda /tmp/out.json` 回 200
- [ ] S3 crawler bucket 出現 `cbc/<ts>.html`、size > 0、內容是 HTML
- [ ] S3 exec-result bucket 出現 `cbc/<ts>.result.json`
- [ ] CloudWatch log `/aws/lambda/crawler-sandbox-internal-lambda` 出現：
  - `reading s3://...`
  - `EC2 callback 200: {"saved": "/tmp/internal-callback/...", "size": ...}`
- [ ] EventBridge 規則 `crawler-sandbox-daily-trigger` 為 `ENABLED`
- [ ] 手動執行 Fargate（`SUBNET` / `SG` 來自 stack output `FargateRunSubnetId` / `FargateRunSecurityGroupId`；`assignPublicIp=ENABLED` 由 run-task 命令帶入，不在 task def 裡）：
  ```
  aws ecs run-task \
    --cluster crawler-sandbox-cluster \
    --task-definition crawler-sandbox-fargate-task \
    --launch-type FARGATE \
    --network-configuration "awsvpcConfiguration={subnets=[$SUBNET],securityGroups=[$SG],assignPublicIp=ENABLED}"
  ```
- [ ] S3 crawler bucket 多一份 `cbc/<ts>.fargate.html`
- [ ] CloudWatch log `/ecs/crawler-sandbox-fargate-task` 出現 `saved s3://...`
- [ ] 所有資源帶 tag：`Project=crawler`、`Environment=sandbox`、`ManagedBy=cdk`
- [ ] `cdk destroy --all` 完整清空（destroy 後人工檢查 S3 bucket、CW log group、ENI、VPC endpoint 是否清乾淨；目前未實測）

## Task 1：建 ConfigStack

- [ ] 建 7 個靜態 SSM 字串參數：`db/host`、`db/port`、`db/username`、`db/password`、`lambda/layer1-arn`、`aws/region`、`crawler/target-url`
- [ ] **不**在 ConfigStack 建 `s3/data-bucket`、`s3/result-bucket`、`ec2/private-ip`：這 3 項要等實際資源 token 回填，由 DataAppStack 建立（避免 placeholder 流到下游）
- [ ] Lambda / Fargate runtime 直接由 CDK 注入環境變數（不從 SSM 讀，IAM 也不給 `ssm:GetParameter`）
- [ ] `cdk synth ConfigStack`
- [ ] commit：`feat(sandbox): config stack with crawler target ssm`

## Task 2：建 NetworkStack（內外網 + S3 Gateway Endpoint）

- [ ] 建 VPC `10.40.0.0/16`
- [ ] Public subnet `10.40.1.0/24`、Private subnet `10.40.10.0/24`，皆 ap-east-2a
- [ ] IGW + public subnet 路由 0.0.0.0/0 → IGW
- [ ] **建 S3 Gateway Endpoint，附加到 private subnet 路由表**（免費）
- [ ] private subnet 路由表只有 local + S3 endpoint（沒 NAT）
- [ ] 建 3 個 SG：
  - `ec2-sg`：inbound TCP 8080 from `lambda-vpc-sg`；outbound none
  - `lambda-vpc-sg`：outbound TCP 8080 → `ec2-sg`、outbound HTTPS（給 S3 Gateway Endpoint）
  - `fargate-sg`：outbound HTTPS（cbc.gov.tw + S3）
- [ ] `cdk synth NetworkStack`
- [ ] commit：`feat(sandbox): network stack with private subnet and s3 gw endpoint`

## Task 3：建 DataAppStack（EC2 在 private subnet）

- [ ] 建 EC2 IAM role：S3 RW、CloudWatch Logs write（不需 SSM）
- [ ] 建 EC2 t4g.nano：
  - 放 **private subnet**
  - **`associatePublicIpAddress: false`**
  - **不分配 EIP**
  - AMI `MachineImage.latestAmazonLinux2023({ cpuType: AmazonLinuxCpuType.ARM_64 })`
  - EBS root 8 GiB gp3
- [ ] **不建 data volume、不建 snapshot policy**
- [ ] user data 從 `lib/ec2/user-data.sh` 載入：
  - 寫 `/opt/callback-server.py`（Python stdlib HTTP server，POST 寫 `/tmp/internal-callback/<ts>.json`）
  - 寫 `/etc/systemd/system/callback.service`
  - `systemctl daemon-reload && systemctl enable --now callback.service`
  - `echo "validation ok" > /tmp/ready`
- [ ] 建 S3 buckets × 2：SSE-S3、Block Public Access、`autoDeleteObjects: true`、`removalPolicy: DESTROY`、bucket name 帶 account id（`crawler-sandbox-data-<accountId>` / `crawler-sandbox-exec-result-<accountId>`）
- [ ] 把 `ec2.instancePrivateIp`、bucket name 寫入 SSM（`/crawler/sandbox/ec2/private-ip`、`/crawler/sandbox/s3/data-bucket`、`/crawler/sandbox/s3/result-bucket`）並暴露為 stack output
- [ ] `cdk synth DataAppStack`
- [ ] commit：`feat(sandbox): private-subnet ec2 with python callback server`

## Task 4：建 ComputeCrawlerStack（真實樣本爬蟲 + 內網 callback 鏈）

- [ ] 寫 `lib/lambda/public-crawler/index.py`（爬 cbc.gov.tw → 寫 S3 raw + result）
- [ ] 寫 `lib/lambda/internal-callback/index.py`（讀 S3 → POST EC2 8080）
- [ ] 寫 `lib/fargate/Dockerfile`、`lib/fargate/main.py`
- [ ] 建 Public Lambda：
  - runtime python3.11、**不掛 VPC**、timeout 30s、memory 256 MB
  - env `DATA_BUCKET`、`RESULT_BUCKET`、`TARGET_URL` 由 CDK 直接注入（不從 SSM 讀）
  - IAM：S3 PutObject 限定兩個 bucket
- [ ] 建 EventBridge 規則 `crawler-sandbox-daily-trigger`（`rate(1 day)`），target = Public Lambda
- [ ] 建 Internal Lambda：
  - runtime python3.11、**掛 private subnet + lambda-vpc-sg**
  - env `EC2_PRIVATE_IP`、`EC2_CALLBACK_PORT` 由 CDK 直接注入（cross-stack token + config 值）
  - timeout 30s、memory 256 MB
  - IAM：S3 GetObject 限定 exec-result bucket
  - S3 trigger：exec-result bucket、`ObjectCreated:Put`
- [ ] **不**自建業務用 ECR repository。用 `DockerImageAsset` 從 `lib/fargate/` 自動 build，推到 **CDK bootstrap asset repository**
- [ ] 建 ECS cluster + Fargate task definition
  - 256 CPU / 512 MB
  - container image 來自 DockerImageAsset
  - 不建 FargateService、不建 EventBridge 排程；輸出 cluster name / task def family / public subnet id / fargate-sg id 四項，**執行靠人工 `aws ecs run-task`**（subnet=public、`assignPublicIp=ENABLED` 由命令帶入）
  - env `S3_FILE_BUCKET`、`TARGET_URL` 由 CDK 直接注入（不從 SSM 讀）
  - task IAM role：S3 PutObject 限定 crawler bucket
- [ ] CloudWatch log groups：retention 1 天、`removalPolicy: DESTROY`
- [ ] `cdk synth ComputeCrawlerStack`
- [ ] commit：`feat(sandbox): compute-crawler with internal callback chain`

## Task 5：部署與驗證

- [ ] 開啟本機 Docker daemon
- [ ] `cdk deploy --all`（含 image build / push）
- [ ] 跑 Validation Checklist 全部
- [ ] 特別確認：
  - EC2 `aws ec2 describe-instances` 顯示 `PublicIpAddress: null`
  - Internal Lambda log 出現 `EC2 callback 200`
- [ ] 截圖 / 文字記錄結果
- [ ] commit：`docs(sandbox): deployment validation log`

## Task 6：destroy 驗證

- [ ] `cdk destroy --all`
- [ ] 確認 S3 bucket、CloudWatch log group、ENI、EventBridge rule、VPC endpoint 都清掉（注意：Fargate image 推進的是 CDK bootstrap asset repo，本 stack 沒自建 ECR repo，因此 `cdk destroy` 不會刪 image，bootstrap repo 留存屬正常）
- [ ] AWS console 確認無殘留
- [ ] commit：`docs(sandbox): destroy validation log`

## Task 7：成本驗證

- [ ] 部署後 24 小時，查 AWS Cost Explorer
- [ ] 對照 `docs/架構驗證環境每日成本估算.md` 校正
- [ ] 確認 < $0.50/day
- [ ] commit：`docs(sandbox): cost reconciliation`

## Task 8：Plan Self-Review

- [ ] `rg -n "MySQL|Tomcat|tomcat|mysqld|RDS" docs/架構驗證環境*.md` 確認 RDS / MySQL / Tomcat 只在「不裝」「銜接 prod」段出現
- [ ] `rg -n "snapshot|Snapshot" docs/架構驗證環境*.md` 確認 snapshot 只在「不做」說明出現
- [ ] `rg -n "Public IP|EIP|Elastic IP" docs/架構驗證環境*.md` 確認 EC2 在內網（無 EIP）
- [ ] `rg -n "private subnet|Private subnet" docs/架構驗證環境*.md` 確認 EC2、Internal Lambda 在 private subnet 有寫
- [ ] `rg -n "EC2 callback|callback-server" docs/架構驗證環境*.md` 確認內網 callback 鏈有寫
- [ ] `rg -n "cbc.gov.tw" docs/架構驗證環境*.md` 確認所有設計、計畫、對照、成本都引用樣本 URL
- [ ] `rg -n "TODO|TBD|FIXME" docs/架構驗證環境*.md`，預期無輸出
- [ ] commit：`docs(sandbox): finalize plan`
