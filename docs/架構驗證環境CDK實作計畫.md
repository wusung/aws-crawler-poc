# Sinopac Crawler 架構驗證環境 CDK 實作計畫

**Goal:** 用 AWS CDK（TypeScript）建立 sandbox 環境，**dual-stack VPC、IPv6 為主、拓樸 B 對外曝露**，CDK 結構與 UAT/prod 一致：

- 目標 EC2 t4g.micro 在 **private subnet**，dual-stack ENI（IPv6 GUA + 私有 IPv4），user data 啟動 Python stdlib dual-stack HTTP callback server，listen `[::]:8080`
- Public Lambda 跑真實 cbc.gov.tw 樣本爬蟲（IPv4-only 站點，仍走 IPv4），寫 S3
- S3 trigger 觸發 Internal Lambda（private subnet 內，VPC dual-stack）
- Internal Lambda HTTP POST 到 `http://[<EC2_IPV6>]:8080`，EC2 把 body 寫到 `/tmp/internal-callback/<ts>.json`
- Fargate 跑同樣樣本爬蟲（public subnet，auto-assign Public IPv4 + IPv6）
- 跳板 EC2 t4g.nano 在 **public subnet、IPv6-only ENI、無 Public IPv4**，user data 安裝 cloudflared，從 SSM SecureString 拿 tunnel token，對 Cloudflare 邊緣建 outbound 443 IPv6 tunnel
- VPC 含 public + private subnet（皆 dual-stack）+ S3 Gateway Endpoint（免費）+ Egress-Only IGW（免費）+ EC2 Instance Connect Endpoint（免 hourly fee）
- 不做 EBS snapshot、不建 NAT、不建 Interface Endpoint、不開 SSM Session Manager、不建 NAT64

**Tech Stack:** AWS CDK v2 (TypeScript)、Amazon Linux 2023 ARM、Lambda Python 3.11 inline（VPC dual-stack `ipv6AllowedForDualStack: true`）、ECS Fargate + 自 build python:3.11-slim image、S3、SSM Parameter Store（含 SecureString tunnel-token，手動 put）、EventBridge、Cloudflare Free（外部依賴）。

## File Structure

### Files To Create

- `infra/bin/app.ts`
- `infra/lib/stacks/network-stack.ts`
- `infra/lib/stacks/data-app-stack.ts`
- `infra/lib/stacks/compute-crawler-stack.ts`
- `infra/lib/stacks/config-stack.ts`
- `infra/lib/stacks/bastion-stack.ts`（**新增**）
- `infra/lib/lambda/public-crawler/index.py`
- `infra/lib/lambda/internal-callback/index.py`
- `infra/lib/ec2/user-data.sh`（產出 dual-stack callback server + systemd unit）
- `infra/lib/ec2/bastion-user-data.sh`（**新增**：cloudflared rpm 安裝 + SSM tunnel-token 載入 + systemd unit）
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
6. **手動前置**：
   - Cloudflare 帳號 + domain（NS 託管於 Cloudflare）
   - Zero Trust dashboard 建空 tunnel 拿 token
   - `aws ssm put-parameter --type SecureString --name /crawler/sandbox/cloudflare/tunnel-token --value <token>`
   - 第一次 `cdk deploy --all` 後再回 Cloudflare dashboard 把目標 EC2 IPv6 GUA 填進 ingress rule

## Implementation Sequence

1. ConfigStack
2. NetworkStack（含 EOIGW、IPv6 CIDR、SG IPv4 + IPv6 規則）
3. DataAppStack（目標 EC2 dual-stack、ipv6AddressCount: 1）
4. ComputeCrawlerStack（Internal Lambda VPC dual-stack）
5. BastionStack（跳板 EC2 IPv6-only、cloudflared）

## 預期 Validation Checklist（部署後手動執行）

> 以下項目目前**僅為預期驗證步驟**，repo 尚無自動化驗證腳本或實測紀錄；部署後需逐項手動跑並回填結果。

- [ ] `cdk deploy --all` 成功，5 stack `CREATE_COMPLETE`
- [ ] 目標 EC2 `running`、**PublicIpAddress 為 null**、**有 IPv6 GUA**、有 Private IPv4
- [ ] 跳板 EC2 `running`、**PublicIpAddress 為 null**、**有 IPv6 GUA**、無 EIP
- [ ] `aws ec2 describe-egress-only-internet-gateways --filters Name=attachment.vpc-id,Values=<vpc-id>` 顯示 1 個 EOIGW、`State: attached`
- [ ] private subnet route table `::/0` 指到 EOIGW（`aws ec2 describe-route-tables --filters Name=vpc-id,Values=<vpc-id>`）
- [ ] EICE 進目標 EC2，`ss -tlnp | grep 8080` 顯示 `tcp6 LISTEN ... [::]:8080`（dual-stack listener）；`/tmp/ready` 內容 `validation ok`
- [ ] EICE 進跳板 EC2 不可行（EICE 只附 private subnet）；改用 EC2 console System Log 看 `cloudflared.service` 啟用、`journalctl` 透過 SSM Run Command 取得，或用 CloudWatch log group
- [ ] `aws ec2 describe-instance-connect-endpoints --filters Name=vpc-id,Values=<vpc-id>` 顯示 1 個 EICE、`State: create-complete`、附在 private subnet
- [ ] `aws ec2-instance-connect ssh --instance-id <目標 EC2 id>` 能登入；`curl -s http://169.254.169.254/latest/meta-data/public-ipv4` 為空、`curl -s http://169.254.169.254/latest/meta-data/ipv6` 有值
- [ ] `aws lambda invoke --function-name crawler-sandbox-public-lambda /tmp/out.json` 回 200
- [ ] S3 crawler bucket 出現 `cbc/<ts>.html`、size > 0、內容是 HTML
- [ ] S3 exec-result bucket 出現 `cbc/<ts>.result.json`
- [ ] CloudWatch log `/aws/lambda/crawler-sandbox-internal-lambda` 出現：
  - `reading s3://...`
  - `EC2 callback 200: {"saved": "/tmp/internal-callback/...", "size": ...}`，URL 形如 `http://[<ipv6>]:8080/result`
- [ ] **Cloudflare tunnel 連通**：Cloudflare Zero Trust dashboard 看到 tunnel 狀態 `HEALTHY`；`curl -v https://sino-crawler.jetsion.com/` 回 200、body 為 `callback ok\n`
- [ ] **POST 跨 tunnel 落地**：`curl -X POST -H "Content-Type: application/json" -d '{"hello":"cloudflare"}' https://sino-crawler.jetsion.com/result` 回 200 JSON；EICE 進目標 EC2 後 `ls /tmp/internal-callback/` 看到新檔
- [ ] **跳板 inbound 為空**：`aws ec2 describe-security-groups --group-ids <bastion-sg>` 的 IpPermissions 為 `[]`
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
- [ ] `cdk destroy --all` 完整清空（destroy 後人工檢查 S3 bucket、CW log group、ENI、VPC endpoint、EICE、EOIGW、跳板 EC2、`bastion-sg` 是否清乾淨；SSM SecureString tunnel-token **不**自動刪，手動 `aws ssm delete-parameter` 並回 Cloudflare dashboard 把 tunnel revoke）

## Task 1：建 ConfigStack

- [ ] 建 7 個靜態 SSM 字串參數：`db/host`、`db/port`、`db/username`、`db/password`、`lambda/layer1-arn`、`aws/region`、`crawler/target-url`
- [ ] **不**在 ConfigStack 建 `s3/data-bucket`、`s3/result-bucket`、`ec2/ipv6`：3 項要等實際資源 token，由 DataAppStack 寫入
- [ ] **不**在 CDK 建 `cloudflare/tunnel-token`：手動 `aws ssm put-parameter --type SecureString` 寫入（避免 secret 進 CFN template）
- [ ] Lambda / Fargate runtime 直接由 CDK 注入環境變數（不從 SSM 讀，IAM 也不給 `ssm:GetParameter`）
- [ ] `cdk synth ConfigStack`
- [ ] commit：`feat(sandbox): config stack with crawler target ssm`

## Task 2：建 NetworkStack（dual-stack VPC + S3 Gateway Endpoint + EOIGW + EICE）

- [ ] 建 VPC `10.40.0.0/16`
- [ ] **加 IPv6 CIDR**：CDK `CfnVPCCidrBlock` 設 `amazonProvidedIpv6CidrBlock: true`，AWS 配發 `/56`
- [ ] Public subnet `10.40.1.0/24` + IPv6 `/64`、Private subnet `10.40.10.0/24` + IPv6 `/64`，皆 ap-east-2a，皆 `assignIpv6AddressOnCreation: true`、`mapPublicIpOnLaunch: false`（跳板要 IPv6-only，不要預設給 Public IPv4）
- [ ] IGW + public subnet 路由 `0.0.0.0/0` → IGW、`::/0` → IGW
- [ ] **建 Egress-Only IGW**：CDK `CfnEgressOnlyInternetGateway`；附在 private subnet 路由表 `::/0`（免費）
- [ ] private subnet 路由表：local + S3 Gateway Endpoint + `::/0` → EOIGW（無 IPv4 0.0.0.0/0、無 NAT）
- [ ] **建 S3 Gateway Endpoint**，附加到 private subnet 路由表（免費）
- [ ] 建 5 個 SG（每條規則 IPv4 / IPv6 明列；IPv6 用 `Peer.anyIpv6()` 或 `Peer.ipv6('::/0')`）：
  - `ec2-sg`：
    - inbound TCP 8080 from `lambda-vpc-sg`（IPv4 + IPv6）
    - inbound TCP 8080 from `bastion-sg`（IPv4 + IPv6）
    - inbound TCP 22 from `eice-sg`（IPv4）
    - outbound none
  - `lambda-vpc-sg`：outbound TCP 8080 → `ec2-sg`（IPv4 + IPv6）、outbound TCP 443 to `0.0.0.0/0` + `::/0`
  - `fargate-sg`：outbound TCP 443 to `0.0.0.0/0`
  - `eice-sg`：outbound TCP 22 → `ec2-sg`（IPv4）
  - `bastion-sg`：
    - inbound none
    - outbound TCP 443 to `::/0`
    - outbound TCP 8080 → `ec2-sg`（IPv6）
    - outbound TCP 53 + UDP 53 to `::/0`
- [ ] **建 EC2 Instance Connect Endpoint（EICE）**：附在 private subnet、套 `eice-sg`、`preserveClientIp: false`；CDK L1 `CfnInstanceConnectEndpoint`
- [ ] **部署前檢查**：`aws ec2 describe-instance-connect-endpoints --filters Name=vpc-id,Values=<vpc-id>` 確認 VPC 內無手動殘留 EICE
- [ ] **部署前檢查**：`aws ssm get-parameter --name /crawler/sandbox/cloudflare/tunnel-token --with-decryption` 能成功取出 token（BastionStack deploy 才不會卡）
- [ ] `cdk synth NetworkStack`
- [ ] commit：`feat(sandbox): dual-stack network with eoigw, ipv6 sg, eice`

## Task 3：建 DataAppStack（目標 EC2 dual-stack 在 private subnet）

- [ ] 建 EC2 IAM role：S3 RW、CloudWatch Logs write（不需 SSM）
- [ ] 建 EC2 t4g.micro：
  - 放 **private subnet**
  - **`associatePublicIpAddress: false`**
  - **不分配 EIP**
  - **`ipv6AddressCount: 1`**（從 subnet IPv6 CIDR 自動分配 GUA）
  - AMI `MachineImage.latestAmazonLinux2023({ cpuType: AmazonLinuxCpuType.ARM_64 })`
  - EBS root 8 GiB gp3
- [ ] **不建 data volume、不建 snapshot policy**
- [ ] user data 從 `lib/ec2/user-data.sh` 載入：
  - 寫 `/opt/callback-server.py`（Python stdlib **dual-stack HTTP server**，bind `[::]:8080`、`IPV6_V6ONLY=0`，POST 寫 `/tmp/internal-callback/<ts>.json`）
  - 寫 `/etc/systemd/system/callback.service`
  - `systemctl daemon-reload && systemctl enable --now callback.service`
  - `echo "validation ok" > /tmp/ready`
- [ ] 建 S3 buckets × 2：SSE-S3、Block Public Access、`autoDeleteObjects: true`、`removalPolicy: DESTROY`、bucket name 帶 account id
- [ ] 把 EC2 IPv6（`Fn.select(0, ec2.attrIpv6Addresses)`）、bucket name 寫入 SSM（`/crawler/sandbox/ec2/ipv6`、`/crawler/sandbox/s3/data-bucket`、`/crawler/sandbox/s3/result-bucket`）並暴露為 stack output（**含 `Ec2Ipv6` output，給後續手動填進 Cloudflare ingress**）
- [ ] `cdk synth DataAppStack`
- [ ] commit：`feat(sandbox): dual-stack ec2 with ipv6 callback server`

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
  - runtime python3.11、**掛 private subnet + lambda-vpc-sg**、**`ipv6AllowedForDualStack: true`**（CDK L2 Lambda 在 `vpc_subnets` 之外用 escape hatch 設 `Cfn.VpcConfig.Ipv6AllowedForDualStack: true`）
  - env `EC2_IPV6`（從 cross-stack `dataAppStack.ec2Ipv6` token）、`EC2_CALLBACK_PORT`（config 值）由 CDK 直接注入
  - 程式：`url = f"http://[{EC2_IPV6}]:{EC2_PORT}/result"`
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

## Task 5：建 BastionStack（跳板 EC2 + cloudflared，IPv6-only）

- [ ] **前置**：Cloudflare 帳號 + domain（NS 託管於 Cloudflare）；Zero Trust dashboard 建空 tunnel 拿 token；`aws ssm put-parameter --type SecureString --name /crawler/sandbox/cloudflare/tunnel-token --value <token>`
- [ ] 寫 `lib/ec2/bastion-user-data.sh`（cloudflared rpm 安裝 + SSM 讀 tunnel-token + systemd unit）
- [ ] 建跳板 IAM role：唯一權限 `ssm:GetParameter` on `arn:aws:ssm:<region>:<account>:parameter/crawler/sandbox/cloudflare/tunnel-token` + CloudWatch Logs write
- [ ] 建跳板 EC2 t4g.nano：
  - 放 **public subnet**
  - **`associatePublicIpAddress: false`**（不要 Public IPv4，省 $0.005/hr）
  - **不分配 EIP**
  - **`ipv6AddressCount: 1`**（從 public subnet IPv6 CIDR 自動分配 GUA）
  - AMI `MachineImage.latestAmazonLinux2023({ cpuType: AmazonLinuxCpuType.ARM_64 })`
  - EBS root 8 GiB gp3
  - 套 `bastion-sg`
- [ ] user data 載入 `lib/ec2/bastion-user-data.sh`
- [ ] CloudWatch log group `/crawler/sandbox/bastion/cloudflared`，retention 1 天、`removalPolicy: DESTROY`
- [ ] stack output：`BastionInstanceId`、`BastionIpv6`、`BastionSecurityGroupId`
- [ ] `cdk synth BastionStack`
- [ ] commit：`feat(sandbox): bastion stack with ipv6-only cloudflared`

## Task 6：部署與驗證

- [ ] 開啟本機 Docker daemon
- [ ] `cdk deploy --all`（含 image build / push）
- [ ] **第一次 deploy 後**：把 stack output `Ec2Ipv6` 填進 Cloudflare Zero Trust dashboard 的 tunnel ingress rule（`https://sino-crawler.jetsion.com` → `http://[<Ec2Ipv6>]:8080`），等 cloudflared reload
- [ ] 跑 Validation Checklist 全部
- [ ] 特別確認：
  - 目標 EC2 `aws ec2 describe-instances` 顯示 `PublicIpAddress: null`、`Ipv6Address` 有值
  - 跳板 EC2 同樣 `PublicIpAddress: null`、`Ipv6Address` 有值
  - Internal Lambda log 出現 `EC2 callback 200`，URL 有 `http://[...]:8080`
  - Cloudflare dashboard tunnel `HEALTHY`，`curl https://sino-crawler.jetsion.com/result` 跨 tunnel POST 成功
  - EICE 連線：`aws ec2-instance-connect ssh --instance-id <目標 EC2 id>` 成功進目標 EC2
- [ ] 截圖 / 文字記錄結果
- [ ] commit：`docs(sandbox): deployment validation log`

## Task 7：destroy 驗證

- [ ] `cdk destroy --all`
- [ ] 確認 S3 bucket、CloudWatch log group、ENI、EventBridge rule、VPC endpoint、EICE、EOIGW、跳板 EC2、`bastion-sg` 都清掉
  - `aws ec2 describe-instance-connect-endpoints` 應為空
  - `aws ec2 describe-egress-only-internet-gateways --filters Name=attachment.vpc-id,Values=<vpc-id>` 應為空
  - 注意：Fargate image 推進的是 CDK bootstrap asset repo，本 stack 沒自建 ECR repo，因此 `cdk destroy` 不會刪 image，bootstrap repo 留存屬正常
- [ ] **手動清**：`aws ssm delete-parameter --name /crawler/sandbox/cloudflare/tunnel-token`；Cloudflare dashboard revoke tunnel
- [ ] AWS console 確認無殘留
- [ ] commit：`docs(sandbox): destroy validation log`

## Task 8：成本驗證

- [ ] 部署後 24 小時，查 AWS Cost Explorer
- [ ] 對照 `docs/架構驗證環境每日成本估算.md` 校正
- [ ] 確認 < $0.50/day（含跳板 EC2 t4g.nano、無 Public IPv4）
- [ ] commit：`docs(sandbox): cost reconciliation`

## Task 9：Plan Self-Review

- [ ] `rg -n "MySQL|Tomcat|tomcat|mysqld|RDS" docs/架構驗證環境*.md` 確認 RDS / MySQL / Tomcat 只在「不裝」「銜接 prod」段出現
- [ ] `rg -n "snapshot|Snapshot" docs/架構驗證環境*.md` 確認 snapshot 只在「不做」說明出現
- [ ] `rg -n "Public IPv4|EIP|Elastic IP" docs/架構驗證環境*.md` 確認目標 EC2 與跳板皆無 Public IPv4
- [ ] `rg -n "private subnet|Private subnet" docs/架構驗證環境*.md` 確認目標 EC2、Internal Lambda、EICE 在 private subnet 有寫
- [ ] `rg -n "EICE|Instance Connect" docs/架構驗證環境*.md` 確認 EICE 在 5 份 docs 皆出現
- [ ] `rg -n "EC2 callback|callback-server" docs/架構驗證環境*.md` 確認內網 callback 鏈有寫
- [ ] `rg -n "cbc.gov.tw" docs/架構驗證環境*.md` 確認所有設計、計畫、對照、成本都引用樣本 URL
- [ ] `rg -n "IPv6|dual-stack|EOIGW|cloudflared|bastion-sg" docs/架構驗證環境*.md` 確認 IPv6 / 跳板 / EOIGW 在 5 份 docs 皆出現
- [ ] `rg -n "TODO|TBD|FIXME" docs/架構驗證環境*.md`，預期無輸出
- [ ] commit：`docs(sandbox): finalize plan`
