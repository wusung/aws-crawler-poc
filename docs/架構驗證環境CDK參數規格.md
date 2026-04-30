# Sinopac Crawler 架構驗證環境 CDK 參數規格

## 目的

定義架構驗證（sandbox）環境 CDK 部署所需的參數集。事實來源：

- `infra/lib/config/env-config.ts`（介面、required keys 列表、loader）
- `infra/cdk.context.json`（sandbox 實際值）

驗證環境跑真實樣本爬蟲（cbc.gov.tw），目標 EC2 在 private subnet 跑 Python stdlib **dual-stack** HTTP callback server（listen `[::]:8080`）取代 Tomcat。對外曝露採用 **拓樸 B**：跳板 EC2 在 public subnet、IPv6-only ENI、無 Public IPv4，跑 cloudflared 對 Cloudflare Tunnel 建 outbound 443。

## Environment Context（cdk.context.json required keys）

下表內的 key 必須出現在 `cdk.context.json`（缺一即 `loadEnvConfig` throw）。AWS Account ID **不在** context，由部署環境變數 `CDK_DEFAULT_ACCOUNT` 注入；region 由 `awsRegion` 控制。

| Key | Type | Sandbox 值 | Used By |
|---|---|---|---|
| environmentName | string | `sandbox` | naming 全域 |
| projectName | string | `crawler` | naming 全域 |
| awsRegion | string | `ap-east-2` | App env / SSM `aws/region` |
| vpcCidr | string | `10.40.0.0/16` | NetworkStack |
| publicSubnetCidr | string | `10.40.1.0/24` | NetworkStack |
| privateSubnetCidr | string | `10.40.10.0/24` | NetworkStack |
| availabilityZone | string | `ap-east-2a` | NetworkStack（單 AZ） |
| ec2InstanceType | string | `t4g.micro` | DataAppStack（目標 EC2；Free Tier eligible；`t4g.nano` 在新帳號 Free Tier 限制下被 EC2 API 拒絕） |
| ec2RootVolumeGiB | number | `8` | DataAppStack |
| ec2CallbackPort | number | `8080` | NetworkStack（SG 規則）+ Internal Lambda env |
| bastionInstanceType | string | `t4g.nano` | BastionStack（跳板可用 nano，IAM 預設無 Free Tier 衝突，因為 t4g 共用 750 hr 額度，主 EC2 已耗 720 hr，剩 30 hr 給跳板，超出按需付費） |
| bastionRootVolumeGiB | number | `8` | BastionStack |
| cloudflareTunnelHostname | string | `sino-crawler.jetsion.com` | 文件提示用（runtime 不讀，由 Cloudflare dashboard 管 ingress） |
| lambdaRuntime | string | `python3.11` | ComputeCrawlerStack |
| publicLambdaTimeoutSeconds | number | `30` | ComputeCrawlerStack |
| publicLambdaMemoryMiB | number | `256` | ComputeCrawlerStack |
| internalLambdaTimeoutSeconds | number | `30` | ComputeCrawlerStack |
| internalLambdaMemoryMiB | number | `256` | ComputeCrawlerStack |
| lambdaScheduleExpression | string | `rate(1 day)` | ComputeCrawlerStack |
| ecsTaskCpu | number | `256` | ComputeCrawlerStack |
| ecsTaskMemoryMiB | number | `512` | ComputeCrawlerStack |
| crawlerTargetUrl | string | `https://www.cbc.gov.tw/tw/lp-645-1.html` | Lambda env / Fargate env / SSM `crawler/target-url` |
| logRetentionDays | number | `1` | Lambda + ECS + cloudflared log group |

不在 context 的相關設定（在程式碼中直接綁定）：

- AMI：`MachineImage.latestAmazonLinux2023({ cpuType: ARM_64 })`，目標 EC2 與跳板共用，無 `ec2AmiId` 參數
- VPC IPv6 CIDR：`amazonProvidedIpv6CidrBlock: true`，由 AWS 配發 `/56`，**不**寫死，無 `vpcIpv6Cidr` 參數
- Subnet IPv6 CIDR：`assignIpv6AddressOnCreation: true`，CDK 從 VPC `/56` 自動切 `/64` 給每個 subnet，無 `*SubnetIpv6Cidr` 參數
- 目標 EC2 placement / public IP：`vpcSubnets: { subnets: [privateSubnet] }`、`associatePublicIpAddress: false`、`ipv6AddressCount: 1`，無對應 context 參數
- 跳板 EC2 placement / public IP：`vpcSubnets: { subnets: [publicSubnet] }`、`associatePublicIpAddress: false`、`ipv6AddressCount: 1`（**不要 Public IPv4**），無對應 context 參數
- Internal Lambda placement：`vpcSubnets: { subnets: [privateSubnet] }`、`allowPublicSubnet: false`、`ipv6AllowedForDualStack: true`（escape hatch），無 `internalLambdaSubnetType` 參數
- Fargate placement：透過 stack output `FargateRunSubnetId` / `FargateRunSecurityGroupId` 輸出 public subnet + fargate-sg，由人工 `run-task` 帶入；無 `ecsTaskSubnetType` 參數
- Bucket 名稱：`naming.bucket("data" | "exec-result", Aws.ACCOUNT_ID)` 自動拼出 `crawler-sandbox-data-<accountId>` / `crawler-sandbox-exec-result-<accountId>`，無 `crawlerDataBucketName` / `execResultBucketName` 參數
- Cloudflare tunnel name / ingress hostname：在 Cloudflare Zero Trust dashboard 管，CDK 不碰；`cloudflareTunnelHostname` 僅作文件提示
- Cloudflare tunnel token：**手動 SecureString** `aws ssm put-parameter`，不在 cdk.context.json、不在 stack code

## 不需要的參數（驗證環境省略）

| 參數 | 省略原因 |
|---|---|
| `ec2DataVolumeGiB` | 不裝 MySQL，無 data volume |
| `ec2KeyPairName` | EICE 用 `aws ec2-instance-connect ssh` 推臨時 key（60 秒有效），不需固定 keypair |
| `sshAllowedCidrs` | 外網不開 SSH；22 port 只開 `eice-sg` |
| `httpAllowedCidrs` | 目標 EC2 不對外，8080 只開給 `lambda-vpc-sg` + `bastion-sg`（IPv6） |
| `bastionInboundAllowedCidrs` | 跳板 inbound 為空，無對外開 port |
| `mysqlVersion`、`mysqlSchemaName`、`mysqlAppUser`、`mysqlBufferPoolSize`、`mysqlMaxConnections` | 不裝 MySQL |
| `tomcatVersion`、`javaVersion`、`tomcatXms`、`tomcatXmx` | 不裝 Tomcat |
| `crawlerImageTag` | 用 CDK DockerImageAsset 自動 build / push |
| `ebsSnapshotRetention` | 不做 snapshot |
| `natGatewayCount` | 不建 NAT |
| `interfaceVpcEndpoints` | 不建 Interface Endpoint |
| `elasticIpCount` | 目標 EC2 與跳板皆無 EIP |
| `albConfig`（domain、cert ARN、idle timeout 等） | 採拓樸 B 跳板，不建 ALB |
| `cloudflareTunnelToken` | 改放 SSM SecureString，**不**進 cdk.context.json |
| `cloudflareApiToken` | CDK 不呼叫 Cloudflare API；ingress 由人工在 dashboard 設 |
| `vpcIpv6Cidr` / `*SubnetIpv6Cidr` | AWS 自動配發 `/56` 與 `/64`，不寫死 |
| `nat64Enabled` | 不啟 NAT64；唯一 IPv4-only 目標由 Fargate / Public Lambda 直接 IPv4 處理 |

## VPC Endpoint / IGW 系列

| 元件 | Type | 是否建立 | 成本 | 用途 |
|---|---|---|---|---|
| Internet Gateway（IGW） | - | **建立** | 免費 | public subnet IPv4 + IPv6 雙向（Fargate IPv4 出網、跳板 IPv6 出網） |
| Egress-Only IGW（EOIGW） | - | **建立** | **免費** | private subnet IPv6 outbound（無 inbound）；本 POC 內 Internal Lambda、目標 EC2 都不主動 IPv6 出網，主要為架構完整性與 user data dnf install 等管理需求保留 |
| S3 Gateway Endpoint | Gateway | **建立** | **免費** | Internal Lambda（private subnet）讀 S3 |
| ECR API / DKR Interface Endpoint | Interface | 不建 | $1.01/day | sandbox 不需，Fargate 在 public subnet 走 IGW |
| CloudWatch Logs Interface Endpoint | Interface | 不建 | $0.34/day | sandbox 不需，內網 Lambda 透過 AWS managed |
| SSM / SSMMessages / EC2Messages Interface Endpoint | Interface | 不建 | $1.01/day | sandbox 放棄 SSM Session Manager，改用 EICE |
| NAT Gateway | - | 不建 | $1.49/day | 不建（無 IPv4 outbound 需求） |
| NAT64 | - | 不建 | 隱含 NAT Gateway 成本 | 唯一 IPv4-only 目標 cbc.gov.tw 由 Fargate / Public Lambda 直接 IPv4 |

S3 Gateway Endpoint 只附加到 **private subnet 路由表**（public subnet 不附加）。EOIGW 只附加到 **private subnet 路由表 `::/0`**。

## EC2 Instance Connect Endpoint（EICE）

EICE **不是** Interface VPC Endpoint，是獨立的 AWS 資源類型；無 hourly fee，單純為 EC2 在 private subnet 提供管理通道。

| 項目 | 值 |
|---|---|
| 是否建立 | **建立** 1 個 |
| Subnet | private subnet |
| Security Group | `eice-sg`（outbound TCP 22 → `ec2-sg`） |
| `preserveClientIp` | `false`（簡化 SG 規則，免在 ec2-sg 開來源 IP） |
| 成本 | hourly $0；只計 SSH session 期間的 data transfer |
| 配額 | per VPC 1、per Subnet 1（皆 AWS 硬性限制、不可調升） |
| CDK construct | L1 `aws_ec2.CfnInstanceConnectEndpoint`（CDK v2 尚無 L2） |

**部署前檢查**：該 VPC 內若有手動殘留的 EICE，CDK 會撞 quota 失敗，須先 `aws ec2 delete-instance-connect-endpoint --instance-connect-endpoint-id <eice-...>` 清掉再 deploy。

## Naming Convention

`<project>-<environment>-<component>` = `crawler-sandbox-<component>`

### 顯式命名（CDK 程式碼指定 name）

| 邏輯 | 名稱 |
|---|---|
| VPC | `crawler-sandbox-vpc`（Name tag） |
| IGW | `crawler-sandbox-igw`（Name tag） |
| Egress-Only IGW | `crawler-sandbox-eoigw`（Name tag） |
| Public subnet | `crawler-sandbox-public-subnet`（Name tag） |
| Private subnet | `crawler-sandbox-private-subnet`（Name tag） |
| Public route table | `crawler-sandbox-public-rt`（Name tag） |
| Private route table | `crawler-sandbox-private-rt`（Name tag） |
| 目標 EC2 instance | `crawler-sandbox-ec2`（`instanceName`） |
| 目標 EC2 role | `crawler-sandbox-ec2-role`（`roleName`） |
| 目標 EC2 SG | `crawler-sandbox-ec2-sg`（`securityGroupName`） |
| 跳板 EC2 instance | `crawler-sandbox-bastion`（`instanceName`） |
| 跳板 EC2 role | `crawler-sandbox-bastion-role`（`roleName`） |
| 跳板 SG | `crawler-sandbox-bastion-sg` |
| Lambda VPC SG | `crawler-sandbox-lambda-vpc-sg` |
| Fargate SG | `crawler-sandbox-fargate-sg` |
| EICE SG | `crawler-sandbox-eice-sg` |
| EC2 Instance Connect Endpoint | `crawler-sandbox-eice`（Name tag） |
| Crawler bucket | `crawler-sandbox-data-<accountId>`（含 account id 確保全 region 唯一） |
| Exec-result bucket | `crawler-sandbox-exec-result-<accountId>` |
| Public Lambda | `crawler-sandbox-public-lambda`（`functionName`） |
| Internal Lambda | `crawler-sandbox-internal-lambda` |
| EventBridge rule | `crawler-sandbox-daily-trigger`（`ruleName`） |
| ECS cluster | `crawler-sandbox-cluster`（`clusterName`） |
| Fargate task def family | `crawler-sandbox-fargate-task` |
| Public Lambda log group | `/aws/lambda/crawler-sandbox-public-lambda` |
| Internal Lambda log group | `/aws/lambda/crawler-sandbox-internal-lambda` |
| Fargate log group | `/ecs/crawler-sandbox-fargate-task` |
| 跳板 cloudflared log group | `/crawler/sandbox/bastion/cloudflared` |

### CDK 自動命名 / 共用資源（不在 stack 顯式指定名稱）

| 邏輯 | 實際 |
|---|---|
| S3 Gateway Endpoint | CDK 自動產生 `vpce-xxxx`，無顯式 name |
| Fargate task definition revision | `crawler-sandbox-fargate-task:<rev>` 由 ECS 配發 |
| Fargate Docker image | 推到 **CDK bootstrap asset repository**（`cdk-hnb659fds-container-assets-<account>-<region>`），不是本 stack 內自建的業務用 ECR repo |
| 各 IAM role / policy（除 EC2 role 外） | CDK 自動產生 |
| Lambda EventSourceMapping、S3 BucketNotification | CDK 自動產生 |

## SSM Parameter

11 個 parameter（7 由 ConfigStack 建、3 由 DataAppStack 建、1 手動 SecureString）。

### ConfigStack（7 個 placeholder + 公開值）

| Path | 值 | 說明 |
|---|---|---|
| `/crawler/sandbox/db/host` | `unused` | RDS placeholder |
| `/crawler/sandbox/db/port` | `0` | RDS placeholder |
| `/crawler/sandbox/db/username` | `unused` | RDS placeholder |
| `/crawler/sandbox/db/password` | `unused` | RDS placeholder（一般 String，非 SecureString） |
| `/crawler/sandbox/lambda/layer1-arn` | `unused` | Lambda layer placeholder |
| `/crawler/sandbox/aws/region` | `ap-east-2` | 區域常數 |
| `/crawler/sandbox/crawler/target-url` | `https://www.cbc.gov.tw/tw/lp-645-1.html` | 樣本 URL |

### DataAppStack（3 個由實際資源回填）

bucket name 與 EC2 IPv6 GUA 需要由建立資源的 stack 寫入。

| Path | 值來源 |
|---|---|
| `/crawler/sandbox/s3/data-bucket` | `dataBucket.bucketName` token |
| `/crawler/sandbox/s3/result-bucket` | `resultBucket.bucketName` token |
| `/crawler/sandbox/ec2/ipv6` | `Fn.select(0, ec2Instance.attrIpv6Addresses)` token |

`/crawler/sandbox/ec2/private-ip` 在本 sandbox 移除（Internal Lambda 改走 IPv6 GUA），UAT/Prod 的 IPv4 callback 才有需要。

### 手動寫入（不在 CDK 程式碼）

| Path | 類型 | 值來源 | 用途 |
|---|---|---|---|
| `/crawler/sandbox/cloudflare/tunnel-token` | **SecureString** | Cloudflare Zero Trust dashboard 建 tunnel 後得到 | 跳板 EC2 user data 在 boot 時讀一次，寫入 cloudflared service env file |

理由：tunnel token 是 secret，不能進 cdk.context.json（會被 commit）也不適合放進 CFN template（會出現在 stack drift / template export）。手動 `aws ssm put-parameter --type SecureString` 確保只走 SSM 加密通道，跳板 IAM role 限定只能讀這一條。

### Lambda / Fargate 是否從 SSM 讀？

**否**（runtime 完全不讀）。所有 runtime 環境變數由 CDK 在 stack 中直接注入：

| Runtime | 環境變數 | 注入來源 |
|---|---|---|
| Public Lambda | `TARGET_URL` | `config.crawlerTargetUrl` |
| Public Lambda | `DATA_BUCKET` | `dataBucket.bucketName` token |
| Public Lambda | `RESULT_BUCKET` | `resultBucket.bucketName` token |
| Internal Lambda | `EC2_IPV6` | `Fn.select(0, ec2Instance.attrIpv6Addresses)` token |
| Internal Lambda | `EC2_CALLBACK_PORT` | `config.ec2CallbackPort` |
| Fargate container | `S3_FILE_BUCKET` | `dataBucket.bucketName` token |
| Fargate container | `TARGET_URL` | `config.crawlerTargetUrl` |

### 跳板 EC2 是否從 SSM 讀？

**是**，唯一例外。跳板 user data 在 boot 時 `aws ssm get-parameter --with-decryption` 讀 `/crawler/sandbox/cloudflare/tunnel-token`。跳板 IAM role 唯一給的權限就是這條。

ConfigStack / DataAppStack 寫入的 10 個 SSM 參數（含結構 placeholder）目前是「結構驗證」用途，沒任何 runtime 程式碼會去 `ssm.get_parameter`；因此 Lambda / Fargate IAM 無 `ssm:GetParameter` 權限。

## Field Collection Checklist

- 目標 AWS 帳號 ID（透過 `CDK_DEFAULT_ACCOUNT` 環境變數提供）
- 目標 region（ap-east-2）已啟用 EC2、Lambda、Fargate、ECR、CloudWatch、SSM、EventBridge
- IAM 部署用 role 已 `cdk bootstrap` 過
- 本機 Docker daemon 可用（CDK DockerImageAsset 用）
- **Cloudflare 帳號** + 託管 domain（NS 指向 Cloudflare）
- **Cloudflare Zero Trust dashboard** 建好空 tunnel 並產出 token
- `aws ssm put-parameter --type SecureString --name /crawler/sandbox/cloudflare/tunnel-token --value <token>` 已執行（部署 BastionStack 前）
- 確認該 VPC 內無手動殘留的 EICE（per-VPC / per-subnet 各 1 個的硬性限制）

## Recommended CDK Input Model

- `cdk.context.json` 直接寫死 sandbox 參數（無敏感資訊）
- **唯一需要事先 `aws ssm put-parameter`** 的是 Cloudflare tunnel token（SecureString）
- crawler target URL 可在 cdk.context.json 改別的網址做泛用驗證
- Cloudflare hostname 與 ingress rule 在 Cloudflare dashboard 設，CDK 不碰
