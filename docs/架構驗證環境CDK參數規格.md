# Sinopac Crawler 架構驗證環境 CDK 參數規格

## 目的

定義架構驗證（sandbox）環境 CDK 部署所需的參數集。事實來源：

- `infra/lib/config/env-config.ts`（介面、required keys 列表、loader）
- `infra/cdk.context.json`（sandbox 實際值）

驗證環境跑真實樣本爬蟲（cbc.gov.tw），EC2 在 private subnet 跑 Python stdlib HTTP callback server 取代 Tomcat。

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
| ec2InstanceType | string | `t4g.micro` | DataAppStack（Free Tier eligible；`t4g.nano` 在新帳號 Free Tier 限制下被 EC2 API 拒絕） |
| ec2RootVolumeGiB | number | `8` | DataAppStack |
| ec2CallbackPort | number | `8080` | NetworkStack（SG 規則）+ Internal Lambda env |
| lambdaRuntime | string | `python3.11` | ComputeCrawlerStack |
| publicLambdaTimeoutSeconds | number | `30` | ComputeCrawlerStack |
| publicLambdaMemoryMiB | number | `256` | ComputeCrawlerStack |
| internalLambdaTimeoutSeconds | number | `30` | ComputeCrawlerStack |
| internalLambdaMemoryMiB | number | `256` | ComputeCrawlerStack |
| lambdaScheduleExpression | string | `rate(1 day)` | ComputeCrawlerStack |
| ecsTaskCpu | number | `256` | ComputeCrawlerStack |
| ecsTaskMemoryMiB | number | `512` | ComputeCrawlerStack |
| crawlerTargetUrl | string | `https://www.cbc.gov.tw/tw/lp-645-1.html` | Lambda env / Fargate env / SSM `crawler/target-url` |
| logRetentionDays | number | `1` | Lambda + ECS log group |

不在 context 的相關設定（在程式碼中直接綁定）：

- AMI：`MachineImage.latestAmazonLinux2023({ cpuType: ARM_64 })`，無 `ec2AmiId` 參數
- EC2 placement / public IP：`vpcSubnets: { subnets: [privateSubnet] }`，沒 `associatePublicIpAddress` flag（Instance 預設 false 在 isolated/private 即正確），無 `ec2SubnetType` / `ec2AssociatePublicIp` 參數
- Internal Lambda placement：`vpcSubnets: { subnets: [privateSubnet] }`、`allowPublicSubnet: false`，無 `internalLambdaSubnetType` 參數
- Fargate placement：透過 stack output `FargateRunSubnetId` / `FargateRunSecurityGroupId` 輸出 public subnet + fargate-sg，由人工 `run-task` 帶入；無 `ecsTaskSubnetType` 參數
- Bucket 名稱：`naming.bucket("data" | "exec-result", Aws.ACCOUNT_ID)` 自動拼出 `crawler-sandbox-data-<accountId>` / `crawler-sandbox-exec-result-<accountId>`，無 `crawlerDataBucketName` / `execResultBucketName` 參數

## 不需要的參數（驗證環境省略）

| 參數 | 省略原因 |
|---|---|
| `ec2DataVolumeGiB` | 不裝 MySQL，無 data volume |
| `ec2KeyPairName` | EC2 無對外，不允許 SSH |
| `sshAllowedCidrs` | 不開 SSH |
| `httpAllowedCidrs` | EC2 不對外，8080 只開給 lambda-vpc-sg |
| `mysqlVersion`、`mysqlSchemaName`、`mysqlAppUser`、`mysqlBufferPoolSize`、`mysqlMaxConnections` | 不裝 MySQL |
| `tomcatVersion`、`javaVersion`、`tomcatXms`、`tomcatXmx` | 不裝 Tomcat |
| `crawlerImageTag` | 用 CDK DockerImageAsset 自動 build / push |
| `ebsSnapshotRetention` | 不做 snapshot |
| `natGatewayCount` | 不建 NAT |
| `interfaceVpcEndpoints` | 不建 Interface Endpoint |
| `elasticIpCount` | EC2 在內網無 EIP |

## VPC Endpoint

| Endpoint | Type | 是否建立 | 成本 | 用途 |
|---|---|---|---|---|
| S3 | Gateway | **建立** | **免費** | Internal Lambda（private subnet）讀 S3 |
| ECR API / DKR | Interface | 不建 | $1.01/day | sandbox 不需，Fargate 在 public subnet 走 IGW |
| CloudWatch Logs | Interface | 不建 | $0.34/day | sandbox 不需，內網 Lambda 透過 AWS managed |
| SSM / SSMMessages / EC2Messages | Interface | 不建 | $1.01/day | sandbox 刻意放棄 SSM Session Manager |

S3 Gateway Endpoint 只附加到 **private subnet 路由表**（public subnet 不附加，免費資源也不必額外掛）。

## Naming Convention

`<project>-<environment>-<component>` = `crawler-sandbox-<component>`

### 顯式命名（CDK 程式碼指定 name）

| 邏輯 | 名稱 |
|---|---|
| VPC | `crawler-sandbox-vpc`（Name tag） |
| IGW | `crawler-sandbox-igw`（Name tag） |
| Public subnet | `crawler-sandbox-public-subnet`（Name tag） |
| Private subnet | `crawler-sandbox-private-subnet`（Name tag） |
| Public route table | `crawler-sandbox-public-rt`（Name tag） |
| Private route table | `crawler-sandbox-private-rt`（Name tag） |
| EC2 instance | `crawler-sandbox-ec2`（`instanceName`） |
| EC2 role | `crawler-sandbox-ec2-role`（`roleName`） |
| EC2 SG | `crawler-sandbox-ec2-sg`（`securityGroupName`） |
| Lambda VPC SG | `crawler-sandbox-lambda-vpc-sg` |
| Fargate SG | `crawler-sandbox-fargate-sg` |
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

### CDK 自動命名 / 共用資源（不在 stack 顯式指定名稱）

| 邏輯 | 實際 |
|---|---|
| S3 Gateway Endpoint | CDK 自動產生 `vpce-xxxx`，無顯式 name |
| Fargate task definition revision | `crawler-sandbox-fargate-task:<rev>` 由 ECS 配發 |
| Fargate Docker image | 推到 **CDK bootstrap asset repository**（`cdk-hnb659fds-container-assets-<account>-<region>`），不是本 stack 內自建的業務用 ECR repo |
| 各 IAM role / policy（除 EC2 role 外） | CDK 自動產生 |
| Lambda EventSourceMapping、S3 BucketNotification | CDK 自動產生 |

## SSM Parameter

10 個 parameter，分屬不同 stack：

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

刻意不放在 ConfigStack：bucket name 和 EC2 private IP 需要由建立資源的 stack 寫入，避免 placeholder 流到 Lambda env。

| Path | 值來源 |
|---|---|
| `/crawler/sandbox/s3/data-bucket` | `dataBucket.bucketName` token |
| `/crawler/sandbox/s3/result-bucket` | `resultBucket.bucketName` token |
| `/crawler/sandbox/ec2/private-ip` | `ec2Instance.instancePrivateIp` token |

### Lambda / Fargate 是否從 SSM 讀？

**否**。所有 runtime 環境變數由 CDK 在 stack 中直接注入：

| Runtime | 環境變數 | 注入來源 |
|---|---|---|
| Public Lambda | `TARGET_URL` | `config.crawlerTargetUrl` |
| Public Lambda | `DATA_BUCKET` | `dataBucket.bucketName` token |
| Public Lambda | `RESULT_BUCKET` | `resultBucket.bucketName` token |
| Internal Lambda | `EC2_PRIVATE_IP` | `ec2Instance.instancePrivateIp` token |
| Internal Lambda | `EC2_CALLBACK_PORT` | `config.ec2CallbackPort` |
| Fargate container | `S3_FILE_BUCKET` | `dataBucket.bucketName` token |
| Fargate container | `TARGET_URL` | `config.crawlerTargetUrl` |

ConfigStack / DataAppStack 寫入的 SSM 參數目前是「結構驗證」用途（確認 SSM 路徑、IAM、命名收斂）。沒任何 runtime 程式碼會去 `ssm.get_parameter`；因此 Lambda / Fargate IAM 也無 `ssm:GetParameter` 權限。

驗證環境**不用 SecureString**：值都是 placeholder 或公開 URL。

## Field Collection Checklist

- 目標 AWS 帳號 ID（透過 `CDK_DEFAULT_ACCOUNT` 環境變數提供）
- 目標 region（ap-east-2）已啟用 EC2、Lambda、Fargate、ECR、CloudWatch、SSM、EventBridge
- IAM 部署用 role 已 `cdk bootstrap` 過
- 本機 Docker daemon 可用（CDK DockerImageAsset 用）

## Recommended CDK Input Model

- `cdk.context.json` 直接寫死 sandbox 參數（無敏感資訊）
- 不需要事先 `aws ssm put-parameter`
- 不需要密碼管理
- crawler target URL 可在 cdk.context.json 改別的網址做泛用驗證
