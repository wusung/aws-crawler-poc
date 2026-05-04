# Sinopac Crawler 架構驗證環境 CDK 實作計畫

**Goal:** 用 AWS CDK（TypeScript）建立 sandbox 環境，**dual-stack VPC、IPv6 為主、公網 ALB → 內網 EC2 鏈路**，CDK 結構與 UAT/prod 一致：

- 目標 EC2 t4g.micro 在 **private subnet**，dual-stack ENI（IPv6 GUA + 私有 IPv4），user data 啟動兩支 Python stdlib dual-stack HTTP server：callback `[::]:8080` + web-trigger `[::]:8090`，外加 CloudWatch Agent
- Public Lambda 跑真實 cbc.gov.tw 樣本爬蟲（IPv4-only 站點，仍走 IPv4），寫 S3 raw + result
- S3 trigger 觸發 Internal Lambda（private subnet 內，VPC dual-stack）
- Internal Lambda HTTP POST 到 `http://[<EC2_IPV6>]:8080`，EC2 把 body 寫到 `/tmp/internal-callback/<ts>.json`
- Fargate 跑同樣樣本爬蟲（public subnet A，auto-assign Public IPv4 + IPv6），raw HTML 寫 data-bucket、result JSON 寫 result-bucket
- ECS 排程：EventBridge `rate(1 day)` 直接 target Fargate task（已取代 Lambda 排程）
- 公網 ad-hoc：internet-facing ALB → EC2 web-trigger:8090 `POST /crawl`，由 EC2 用 AWS CLI 呼叫 ECS RunTask 起 Fargate
- VPC 含 public subnet A + B（A dual-stack、B IPv4-only 為 ALB ≥ 2 AZ 要求）+ private subnet（dual-stack）+ S3 Gateway Endpoint（免費）+ Egress-Only IGW（免費）+ EC2 Instance Connect Endpoint（免 hourly fee）
- 不做 EBS snapshot、不建 NAT、不建 Interface Endpoint、不開 SSM Session Manager、不建 NAT64

**Tech Stack:** AWS CDK v2 (TypeScript)、Amazon Linux 2023 ARM、Lambda Python 3.11（VPC dual-stack `ipv6AllowedForDualStack: true`）、ECS Fargate + 自 build python:3.11-slim image、ALB（HTTP listener）、S3、SSM Parameter Store（含 dynamic reference 解耦 cross-stack）、EventBridge（target = ECS task）。

## File Structure

### Files To Create

- `infra/bin/app.ts`
- `infra/lib/stacks/network-stack.ts`
- `infra/lib/stacks/data-app-stack.ts`
- `infra/lib/stacks/compute-crawler-stack.ts`
- `infra/lib/stacks/config-stack.ts`
- `infra/lib/stacks/alb-stack.ts`
- `infra/lib/lambda/public-crawler/index.py`
- `infra/lib/lambda/internal-callback/index.py`
- `infra/lib/ec2/user-data.sh`（產出 callback server :8080 + web-trigger server :8090 + CloudWatch Agent + systemd units）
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
2. NetworkStack（含 public B subnet、EOIGW、IPv6 CIDR、5 個 SG 含 alb-sg、ec2-sg outbound 含 DNS + 443 v4 + 443 v6）
3. DataAppStack（目標 EC2 dual-stack、ipv6AddressCount: 1、user data 含 web-trigger + CloudWatch Agent、IAM 含 ECS RunTask + ec2:Describe* + iam:PassRole；SSM 寫入 4 項：data-bucket、result-bucket、ec2/ipv6、ec2/instance-id）
4. ComputeCrawlerStack（Internal Lambda VPC dual-stack 透過 SSM dynamic reference 取 ec2/ipv6；Fargate task 寫 raw → data-bucket、result → result-bucket；EventBridge 直接 target ECS task）
5. AlbStack（internet-facing ALB、HTTP listener、instance target 透過 SSM dynamic reference 取 ec2/instance-id）

## 預期 Validation Checklist（部署後手動執行）

> 以下項目目前**僅為預期驗證步驟**，repo 尚無自動化驗證腳本或實測紀錄；部署後需逐項手動跑並回填結果。

- [ ] `cdk deploy --all` 成功，5 stack `CREATE_COMPLETE`（Config / Network / DataApp / ComputeCrawler / Alb）
- [ ] 目標 EC2 `running`、**PublicIpAddress 為 null**、**有 IPv6 GUA**、有 Private IPv4
- [ ] `aws ec2 describe-egress-only-internet-gateways --filters Name=attachment.vpc-id,Values=<vpc-id>` 顯示 1 個 EOIGW、`State: attached`
- [ ] private subnet route table `::/0` 指到 EOIGW（`aws ec2 describe-route-tables --filters Name=vpc-id,Values=<vpc-id>`）
- [ ] EICE 進目標 EC2，`ss -tlnp | egrep '8080|8090'` 顯示兩個 dual-stack listener；`/tmp/ready` 內容 `validation ok`；`systemctl status callback crawler-web` 兩 unit 皆 `active`
- [ ] `aws ec2 describe-instance-connect-endpoints --filters Name=vpc-id,Values=<vpc-id>` 顯示 1 個 EICE、`State: create-complete`、附在 private subnet
- [ ] `aws ec2-instance-connect ssh --instance-id <目標 EC2 id>` 能登入；`curl -s http://169.254.169.254/latest/meta-data/public-ipv4` 為空、`curl -s http://169.254.169.254/latest/meta-data/ipv6` 有值
- [ ] `aws ssm get-parameter --name /crawler/sandbox/ec2/ipv6` 與 `/crawler/sandbox/ec2/instance-id` 皆有值（ALB / Internal Lambda 透過 SSM dynamic reference 解析）
- [ ] `aws lambda invoke --function-name crawler-sandbox-public-lambda /tmp/out.json` 回 200
- [ ] S3 data bucket 出現 `cbc/<ts>.html`、size > 0、內容是 HTML
- [ ] S3 result bucket 出現 `cbc/<ts>.result.json`
- [ ] CloudWatch log `/aws/lambda/crawler-sandbox-internal-lambda` 出現：
  - `reading s3://...`
  - `EC2 callback 200: {"saved": "/tmp/internal-callback/...", "size": ...}`，URL 形如 `http://[<ipv6>]:8080/result`
- [ ] EventBridge 規則 `crawler-sandbox-daily-trigger` 為 `ENABLED`，target 為 ECS Fargate task（不是 Lambda）
- [ ] ALB 公網入口：
  - `curl -s http://<AlbDnsName>/health` 回 `{"status":"ok"}`
  - `curl -s -XPOST http://<AlbDnsName>/crawl -H 'X-Requested-By: alice' -d '{}'` 回 202、JSON 含 `taskArn`、`status: submitted`
  - 5–60 秒後 `aws ecs list-tasks --cluster crawler-sandbox-cluster --desired-status STOPPED` 找到該 task、`exitCode: 0`
  - data-bucket 多一份 raw HTML、result-bucket 多一份 result JSON（驗證寫入分流）
  - CloudWatch log `/app/crawler-sandbox-web` 出現 `manual_trigger_submitted` 事件（CloudWatch Agent 走 dualstack endpoint via EOIGW）
- [ ] 手動 debug 執行 Fargate（`SUBNET` / `SG` 來自 stack output `FargateRunSubnetId` / `FargateRunSecurityGroupId`；`assignPublicIp=ENABLED` 由 run-task 命令帶入，不在 task def 裡）：
  ```
  aws ecs run-task \
    --cluster crawler-sandbox-cluster \
    --task-definition crawler-sandbox-fargate-task \
    --launch-type FARGATE \
    --network-configuration "awsvpcConfiguration={subnets=[$SUBNET],securityGroups=[$SG],assignPublicIp=ENABLED}"
  ```
- [ ] CloudWatch log `/ecs/crawler-sandbox-fargate-task` 出現 `saved s3://...`，且包含排程 (`TRIGGER_TYPE=schedule`) 與 ad-hoc (`TRIGGER_TYPE=manual`) 兩種來源
- [ ] 所有資源帶 tag：`Project=crawler`、`Environment=sandbox`、`ManagedBy=cdk`；ALB 額外帶 `StackComponent=alb`
- [ ] `cdk destroy --all` 完整清空（destroy 後人工檢查 S3 bucket、CW log group、ENI、VPC endpoint、EICE、EOIGW、ALB、target group 是否清乾淨）

## Task 1：建 ConfigStack

- [ ] 建 7 個靜態 SSM 字串參數：`db/host`、`db/port`、`db/username`、`db/password`、`lambda/layer1-arn`、`aws/region`、`crawler/target-url`
- [ ] **不**在 ConfigStack 建 `s3/data-bucket`、`s3/result-bucket`、`ec2/ipv6`、`ec2/instance-id`：4 項要等實際資源 token，由 DataAppStack 寫入
- [ ] Lambda / Fargate runtime 直接由 CDK 注入環境變數（不從 SSM 讀，IAM 也不給 `ssm:GetParameter`）；下游 stack 取 EC2 屬性改用 `StringParameter.valueForStringParameter` SSM dynamic reference，避免 cross-stack export 鎖住 EC2 replacement
- [ ] `cdk synth ConfigStack`
- [ ] commit：`feat(sandbox): config stack with crawler target ssm`

## Task 2：建 NetworkStack（dual-stack VPC + S3 Gateway Endpoint + EOIGW + EICE + 5 SG）

- [ ] 建 VPC `10.40.0.0/16`
- [ ] **加 IPv6 CIDR**：CDK `CfnVPCCidrBlock` 設 `amazonProvidedIpv6CidrBlock: true`，AWS 配發 `/56`，再用 `Fn.cidr` 切出 `/64`
- [ ] Public subnet A `10.40.1.0/24` + IPv6 `/64`（ap-east-2a，dual-stack，`assignIpv6AddressOnCreation: true`）
- [ ] Public subnet B `10.40.2.0/24`（ap-east-2b，**IPv4-only**，僅供 ALB ≥ 2 AZ；`mapPublicIpOnLaunch: false`，ALB ENI 由 ALB 控制 public IP）
- [ ] Private subnet `10.40.10.0/24` + IPv6 `/64`（ap-east-2a）
- [ ] IGW + public 路由表：`0.0.0.0/0` → IGW、`::/0` → IGW；A 與 B 共用同一 public route table
- [ ] **建 Egress-Only IGW**：CDK `CfnEgressOnlyInternetGateway`；附在 private subnet 路由表 `::/0`（免費）
- [ ] private subnet 路由表：local + S3 Gateway Endpoint + `::/0` → EOIGW（無 IPv4 0.0.0.0/0、無 NAT）
- [ ] **建 S3 Gateway Endpoint**，附加到 private subnet 路由表（免費）
- [ ] 用 `Vpc.fromVpcAttributes` 包裝給下游 stack 使用（注意：`fromVpcAttributes` 要求 subnet 數為 AZ 數倍數，故只列主 AZ；`publicSubnetB` 由下游 stack 透過明確 array 注入）
- [ ] 建 5 個 SG（同 SG ref 自動覆蓋 IPv4 + IPv6；其餘規則 IPv4 / IPv6 明列）：
  - `ec2-sg`：
    - inbound TCP 8080 from `lambda-vpc-sg`（dual-stack via SG ref）
    - inbound TCP 8090 from `alb-sg`
    - inbound TCP 22 from `eice-sg`
    - outbound UDP 53 to VPC CIDR（DNS 至 .2 resolver）
    - outbound TCP 443 IPv4 to `0.0.0.0/0`（實際只到 S3 via Gateway Endpoint，無 NAT）
    - outbound TCP 443 IPv6 to `::/0`（AWS API endpoints via EOIGW，含 ECS RunTask、CloudWatch Logs、AL2023 dnf dualstack）
  - `alb-sg`：inbound TCP `albListenerPort` from `albAllowedCidrs`（每筆 CIDR 一條）、outbound TCP `webTriggerPort` → `ec2-sg`
  - `lambda-vpc-sg`：outbound TCP 8080 → `ec2-sg`（dual-stack via SG ref）、outbound TCP 443 IPv4 + IPv6（S3 Gateway Endpoint）
  - `fargate-sg`：outbound TCP 443 IPv4（cbc.gov.tw IPv4-only + S3）
  - `eice-sg`：outbound TCP 22 → `ec2-sg`（IPv4）
- [ ] **建 EC2 Instance Connect Endpoint（EICE）**：附在 private subnet、套 `eice-sg`、`preserveClientIp: false`；CDK L1 `CfnInstanceConnectEndpoint`
- [ ] **部署前檢查**：`aws ec2 describe-instance-connect-endpoints --filters Name=vpc-id,Values=<vpc-id>` 確認 VPC 內無手動殘留 EICE
- [ ] `cdk synth NetworkStack`
- [ ] commit：`feat(sandbox): dual-stack network with eoigw, alb-sg, ipv6 sg, eice`

## Task 3：建 DataAppStack（目標 EC2 dual-stack + S3 buckets + web-trigger 控制平面）

- [ ] 建 EC2 IAM role：S3 RW（data + result bucket）、CloudWatch Logs put、`ecs:RunTask` / `ecs:ListTaskDefinitions` / `ecs:DescribeTaskDefinition`、`ec2:DescribeSubnets` / `ec2:DescribeSecurityGroups`、`iam:PassRole`（受 condition `iam:PassedToService = ecs-tasks.amazonaws.com` 限縮）；不需 SSM 權限
- [ ] 建 EC2 t4g.micro：
  - 放 **private subnet**
  - **`associatePublicIpAddress: false`**
  - **不分配 EIP**
  - **`ipv6AddressCount: 1`** 透過 `cfnInstance.ipv6AddressCount = 1` escape hatch（L2 Instance 不直接暴露此屬性）
  - AMI `MachineImage.latestAmazonLinux2023({ cpuType: AmazonLinuxCpuType.ARM_64 })`
  - EBS root 8 GiB gp3、`encrypted: true`、`deleteOnTermination: true`
  - `userDataCausesReplacement: true`（user data 變動觸發 instance 重建）
- [ ] **不建 data volume、不建 snapshot policy**
- [ ] user data 從 `lib/ec2/user-data.sh` 載入並用 token 替換 `__AWS_REGION__` / `__WEB_TRIGGER_PORT__` / `__WEB_TRIGGER_LOG_GROUP__` / `__CLUSTER_NAME__` / `__TASK_FAMILY__` / `__PUBLIC_SUBNET_NAME__` / `__FARGATE_SG_NAME__` / `__TARGET_URL__` / `__JOB_TYPE__` / `__JOB_TIMEOUT_SECONDS__`：
  - `dnf install -y amazon-cloudwatch-agent awscli`（走 dualstack S3 mirror，IPv6 EOIGW）
  - 寫 `/opt/callback-server.py`（dual-stack `[::]:8080`、`IPV6_V6ONLY=0`，POST 寫 `/tmp/internal-callback/<ts>.json`）
  - 寫 `/opt/web-trigger-server.py`（dual-stack `[::]:<webTriggerPort>`，`POST /crawl` 用 `subprocess.run(["aws", ...])` 查 task def + public subnet + fargate-sg、組 network configuration（`assignPublicIp=ENABLED`）後呼叫 `ecs run-task`；`GET /health` 回 `{"status":"ok"}`，stdout / stderr 一律寫 `/var/log/crawler-web.log`）
  - 寫 `/etc/crawler-web.env`（含 `AWS_USE_DUALSTACK_ENDPOINT=true`）
  - 寫 `callback.service` + `crawler-web.service`、`systemctl enable --now`
  - 寫 `/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json`，`endpoint_override: https://logs.<region>.api.aws`（dualstack endpoint，走 IPv6 EOIGW），把 `/var/log/crawler-web.log` 推到 `webTriggerLogGroupName`
  - `echo "validation ok" > /tmp/ready`
- [ ] 建 web log group：`webTriggerLogGroupName`（context 給）、retention 30 天、`removalPolicy: DESTROY`
- [ ] 建 S3 buckets × 2：data-bucket、result-bucket、SSE-S3、Block Public Access、`enforceSSL: true`、`autoDeleteObjects: true`、`removalPolicy: DESTROY`、bucket name 帶 account id
- [ ] 用 `AwsCustomResource` 在 EC2 launch 後 describeInstances 拿到 IPv6 GUA（`AWS::EC2::Instance` 沒有 Ipv6Address return attribute）
- [ ] 把以下 4 項寫入 SSM 並暴露 stack output：
  - `/crawler/sandbox/s3/data-bucket` ← `dataBucket.bucketName`
  - `/crawler/sandbox/s3/result-bucket` ← `resultBucket.bucketName`
  - `/crawler/sandbox/ec2/ipv6` ← `AwsCustomResource` 回讀
  - `/crawler/sandbox/ec2/instance-id` ← `ec2Instance.instanceId`
- [ ] `cdk synth DataAppStack`
- [ ] commit：`feat(sandbox): dual-stack ec2 with callback + web-trigger + cwagent`

## Task 4：建 ComputeCrawlerStack（真實樣本爬蟲 + 內網 callback 鏈 + ECS 排程）

- [ ] 寫 `lib/lambda/public-crawler/index.py`（爬 cbc.gov.tw → 寫 S3 raw + result）
- [ ] 寫 `lib/lambda/internal-callback/index.py`（讀 S3 → POST EC2 8080）
- [ ] 寫 `lib/fargate/Dockerfile`、`lib/fargate/main.py`（讀 `S3_FILE_BUCKET` + `S3_RESULT_BUCKET`，raw 寫 data-bucket、result 寫 result-bucket）
- [ ] 透過 SSM dynamic reference 讀 EC2 IPv6：`StringParameter.valueForStringParameter(this, naming.ssmPath("ec2", "ipv6"))`，避免 cross-stack export 鎖住 EC2 replacement
- [ ] 建 Public Lambda：
  - runtime python3.11、**不掛 VPC**、timeout 30s、memory 256 MB
  - env `DATA_BUCKET`、`RESULT_BUCKET`、`TARGET_URL` 由 CDK 直接注入（不從 SSM 讀）
  - IAM：S3 PutObject 限定兩個 bucket
  - 不掛排程（Fargate 接手日排程）；可手動 `aws lambda invoke` smoke test
- [ ] 建 Internal Lambda：
  - runtime python3.11、**掛 private subnet + lambda-vpc-sg**、**`ipv6AllowedForDualStack: true`**（L1 `CfnFunction.VpcConfig` escape hatch）
  - env `EC2_IPV6`（SSM dynamic reference）、`EC2_CALLBACK_PORT`（config 值）由 CDK 直接注入
  - 程式：`url = f"http://[{EC2_IPV6}]:{EC2_PORT}/result"`
  - timeout 30s、memory 256 MB
  - IAM：S3 GetObject 限定 result bucket
  - S3 trigger：result bucket、`ObjectCreated:Put`
- [ ] **不**自建業務用 ECR repository。用 `DockerImageAsset` 從 `lib/fargate/` 自動 build（`Platform.LINUX_AMD64`），推到 **CDK bootstrap asset repository**
- [ ] 建 ECS cluster + Fargate task definition
  - 256 CPU / 512 MB、`runtimePlatform: { cpuArchitecture: X86_64, operatingSystemFamily: LINUX }`
  - container image 來自 DockerImageAsset
  - container env：`S3_FILE_BUCKET`（data）/ `S3_RESULT_BUCKET`（result）/ `TARGET_URL` / `JOB_TYPE` / `TRIGGER_TYPE`（預設 `schedule`）/ `JOB_ID`（預設 `scheduled-run`）/ `JOB_TIMEOUT_SECONDS` / `REQUESTED_BY`（預設 `system-scheduler`）
  - task IAM role：S3 PutObject 限定 data-bucket + result-bucket（分流）
  - 不建 FargateService；ad-hoc 由 EC2 web-trigger 透過 RunTask 發動，stack 仍輸出 `FargateClusterName` / `FargateTaskDefinitionFamily` / `FargateRunSubnetId`（public subnet A）/ `FargateRunSecurityGroupId`（fargate-sg）四項供 user data 與 debug 用
- [ ] 建 EventBridge 規則 `crawler-sandbox-daily-trigger`（`Schedule.expression(config.ecsScheduleExpression)`），target 直接是 ECS Fargate task（`EcsTask`）：
  - `subnetSelection: { subnetType: PUBLIC }`、`securityGroups: [fargateSg]`、`assignPublicIp: true`
  - container override 注入 `TRIGGER_TYPE=schedule`、`JOB_ID=<EventBridge time>`、其餘 env 同 task def
  - 不再經 Lambda 排程（`lambdaScheduleExpression` 在 context 仍存在但不使用）
- [ ] CloudWatch log groups：retention 30 天、`removalPolicy: DESTROY`
- [ ] `cdk synth ComputeCrawlerStack`
- [ ] commit：`feat(sandbox): compute-crawler with ecs schedule + bucket split`

## Task 5：建 AlbStack（公網入口）

- [ ] 用 SSM dynamic reference 讀 EC2 instance id：`StringParameter.valueForStringParameter(this, naming.ssmPath("ec2", "instance-id"))`，避免 cross-stack export 鎖住 EC2 replacement
- [ ] 建 `ApplicationLoadBalancer`：`internetFacing: true`、`vpcSubnets: { subnets: [publicSubnet, publicSubnetB] }`、`securityGroup: albSg`、`loadBalancerName: naming.resource("alb")`
- [ ] 建 `ApplicationTargetGroup`：`TargetType.INSTANCE`、protocol HTTP、port `webTriggerPort`、唯一 target 用 `InstanceIdTarget(instanceId, webTriggerPort)`、`healthCheck: { path: "/health", protocol: HTTP, port: String(webTriggerPort), healthyHttpCodes: "200", interval: 30s, timeout: 5s, healthyThresholdCount: 2, unhealthyThresholdCount: 3 }`、`deregistrationDelay: 10s`
- [ ] 加 listener：`port: albListenerPort`、protocol HTTP、`defaultAction: ListenerAction.forward([targetGroup])`；不加 ACM cert / Route53 alias
- [ ] stack output：`AlbDnsName`、`AlbArn`、`WebTriggerHealthUrl`、`WebTriggerCrawlUrl`
- [ ] `cdk synth AlbStack`
- [ ] commit：`feat(sandbox): public alb to private ec2 web-trigger`

## Task 6：部署與驗證

- [ ] 開啟本機 Docker daemon
- [ ] `cdk deploy --all`（含 image build / push）
- [ ] 跑 Validation Checklist 全部
- [ ] 特別確認：
  - 目標 EC2 `aws ec2 describe-instances` 顯示 `PublicIpAddress: null`、`Ipv6Address` 有值
  - Internal Lambda log 出現 `EC2 callback 200`，URL 有 `http://[...]:8080`
  - EICE 連線：`aws ec2-instance-connect ssh --instance-id <目標 EC2 id>` 成功進目標 EC2
  - `curl http://<AlbDnsName>/health` 200、`curl -XPOST http://<AlbDnsName>/crawl` 202 並起 Fargate task
  - data-bucket / result-bucket 皆寫入分流檔案
- [ ] 截圖 / 文字記錄結果
- [ ] commit：`docs(sandbox): deployment validation log`

## Task 7：destroy 驗證

- [ ] `cdk destroy --all`
- [ ] 確認 S3 bucket、CloudWatch log group、ENI、EventBridge rule、VPC endpoint、EICE、EOIGW、ALB、target group 都清掉
  - `aws ec2 describe-instance-connect-endpoints` 應為空
  - `aws ec2 describe-egress-only-internet-gateways --filters Name=attachment.vpc-id,Values=<vpc-id>` 應為空
  - `aws elbv2 describe-load-balancers` 應無 `crawler-sandbox-alb`
  - 注意：Fargate image 推進的是 CDK bootstrap asset repo，本 stack 沒自建 ECR repo，因此 `cdk destroy` 不會刪 image，bootstrap repo 留存屬正常
- [ ] AWS console 確認無殘留
- [ ] commit：`docs(sandbox): destroy validation log`

## Task 8：成本驗證

- [ ] 部署後 24 小時，查 AWS Cost Explorer
- [ ] 對照 `docs/架構驗證環境每日成本估算.md` 校正
- [ ] 確認 ≈ $0.70/day（含 ALB ~$0.54/day；無 ALB 情境僅 $0.16/day）
- [ ] commit：`docs(sandbox): cost reconciliation`

## Task 9：Plan Self-Review

- [ ] `rg -n "MySQL|Tomcat|tomcat|mysqld|RDS" docs/架構驗證環境*.md` 確認 RDS / MySQL / Tomcat 只在「不裝」「銜接 prod」段出現
- [ ] `rg -n "snapshot|Snapshot" docs/架構驗證環境*.md` 確認 snapshot 只在「不做」說明出現
- [ ] `rg -n "Public IPv4|EIP|Elastic IP" docs/架構驗證環境*.md` 確認目標 EC2 無 Public IPv4
- [ ] `rg -n "private subnet|Private subnet" docs/架構驗證環境*.md` 確認目標 EC2、Internal Lambda、EICE 在 private subnet 有寫
- [ ] `rg -n "EICE|Instance Connect" docs/架構驗證環境*.md` 確認 EICE 在所有 5 份 docs 皆出現
- [ ] `rg -n "ALB|web-trigger|albAllowedCidrs" docs/架構驗證環境*.md` 確認 ALB / web-trigger 在所有 5 份 docs 皆出現
- [ ] `rg -n "EC2 callback|callback-server" docs/架構驗證環境*.md` 確認內網 callback 鏈有寫
- [ ] `rg -n "cbc.gov.tw" docs/架構驗證環境*.md` 確認所有設計、計畫、對照、成本都引用樣本 URL
- [ ] `rg -n "IPv6|dual-stack|EOIGW" docs/架構驗證環境*.md` 確認 IPv6 / EOIGW 在所有 5 份 docs 皆出現
- [ ] `rg -n "bastion|cloudflare|cloudflared|tunnel|jetsion|sino-crawler|拓樸 B|跳板" docs/ infra/`，預期 0 hit（除 IAM action `ec2-instance-connect:OpenTunnel` 之外）
- [ ] `rg -n "outbound none|不對外曝露|不建[^議].{0,8}ALB|UAT/Prod 才引入 ALB|POC 不模擬對外 ingress" docs/架構驗證環境*.md`，預期 0 hit（已採 ALB，原始「不曝露」假設失效；regex 排除「不建議」這種良性詞）
- [ ] `rg -n "TODO|TBD|FIXME" docs/架構驗證環境*.md`，預期無輸出
- [ ] commit：`docs(sandbox): finalize plan`
