# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository 狀態

目前**只有 `docs/`**，AWS CDK 專案尚未 bootstrap。所有開發前先讀完 `docs/` 五份設計文件再動手；它們是這個 POC 的事實來源，文件皆為正體中文。

- `docs/架構驗證環境架構與CDK設計.md` — 主設計（VPC 拓樸、Lambda/Fargate/EC2 角色、EC2 user data、Lambda 程式碼、安全邊界）
- `docs/架構驗證環境CDK實作計畫.md` — 8 個 task 的實作順序與檔案結構
- `docs/架構驗證環境CDK參數規格.md` — `cdk.context.json` 應有的鍵與「刻意省略」清單
- `docs/架構驗證環境CDK資源對照表.md` — Sandbox / UAT / Prod 元件對照
- `docs/架構驗證環境每日成本估算.md` — < $0.20/day 預算與省錢決策依據

## Goal of this POC

純架構驗證（smoke test），用真實樣本爬蟲（`https://www.cbc.gov.tw/tw/lp-645-1.html`）跑通端到端業務鏈：

1. **外網 → S3**：Public Lambda（無 VPC）+ Fargate（public subnet）爬 cbc.gov.tw 寫入 S3
2. **S3 trigger → Internal Lambda**：exec-result bucket `ObjectCreated:Put` 觸發 VPC 內 Lambda
3. **Internal Lambda → EC2 內網檔案寫入**：HTTP POST 到 EC2 私有 IP:8080，EC2 callback server 把 body 寫到 `/tmp/internal-callback/<ts>.json`

驗證鏈跑通即達標，**不**部署 Tomcat / MySQL / ROOT.war / Lambda layer / EBS snapshot。

## 計畫的 file structure（尚未建立）

```
infra/
├── bin/app.ts
├── lib/
│   ├── stacks/{network,data-app,compute-crawler,config}-stack.ts
│   ├── lambda/public-crawler/index.py
│   ├── lambda/internal-callback/index.py
│   ├── ec2/user-data.sh
│   ├── fargate/{Dockerfile,main.py}
│   └── config/{env-config,naming}.ts
```

CDK v2、TypeScript、4 個 stack（ConfigStack → NetworkStack → DataAppStack → ComputeCrawlerStack）。

## Bootstrap 與部署（實作後）

```bash
cd infra
npm init -y && npm i aws-cdk-lib constructs typescript ts-node @types/node
cdk init app --language typescript
cdk bootstrap          # 首次，target = ap-east-2
cdk deploy --all       # 含 DockerImageAsset 自動 build/push，需本機 Docker daemon
cdk destroy --all      # 完整 cycle < 30 分鐘
```

## 架構硬性限制（修改 CDK 程式碼前必讀）

這些約束是有意的設計決策，不是疏漏。動手改 CDK 前若想偏離，先改 docs 並說明理由：

- **EC2 必須在 private subnet**：`associatePublicIpAddress: false`、無 EIP、無 Public IP、不從外網開 SSH。是這個 POC 真正要驗證的事。
- **Public Lambda 不掛 VPC**：直接走 AWS managed network 出公網爬 cbc.gov.tw，避開 NAT 成本。
- **Internal Lambda 必須掛 private subnet + `lambda-vpc-sg`**：呼叫 EC2 私有 IP 必須在 VPC 內。
- **Fargate 放 public subnet + `assignPublicIp=ENABLED`**：沙盒省 NAT；UAT/Prod 才搬回 private。
- **不建 NAT Gateway**（省 $1.49/day）、**不建 Interface VPC Endpoint**（省 $2.02/day）。SSM Session Manager 仍然不用，改用 **EC2 Instance Connect Endpoint（EICE）** 作為唯一管理通道：免 hourly fee、不需 NAT、不需 Interface Endpoint，連線走 AWS API control plane → EICE ENI → EC2 私有 IP，全程不經公網。
- **EICE 必須由 CDK 擁有**：每個 VPC 與每個 subnet 各只能有 1 個 EICE（AWS 硬性限制、不可調升），手動先建會讓 CDK 部署失敗。`cdk deploy` 前先確認該 VPC 內**無**手動殘留的 EICE。
- **建 S3 Gateway Endpoint**（免費）：給 private subnet 的 Internal Lambda 讀 S3。
- **EC2 user data 用 Python stdlib `BaseHTTPRequestHandler:8080`** 取代 Tomcat / ROOT.war；不要裝 yum 套件，AL2023 ARM 內建 Python 3。
- **SG 規則**：`ec2-sg` inbound 8080 only from `lambda-vpc-sg`、inbound 22 only from `eice-sg`、outbound none；`lambda-vpc-sg` outbound 8080 + 443；`fargate-sg` outbound 443；`eice-sg` outbound 22 → `ec2-sg`。
- **S3 bucket**：`autoDeleteObjects: true`、`removalPolicy: DESTROY`、SSE-S3、Block Public Access。
- **CloudWatch Logs retention 1 天**、`removalPolicy: DESTROY`。
- **不裝 MySQL / Tomcat / EBS data volume / snapshot policy**；`docs/...參數規格.md` 的「不需要的參數」清單列出全部省略項。
- **Naming convention**：`<project>-<environment>-<component>`（例 `crawler-sandbox-public-lambda`）。
- **Tag**：`Project=crawler`、`Environment=sandbox`、`ManagedBy=cdk`，全資源套用。
- **Region**：`ap-east-2`（Taipei）。

## 部署後驗證重點

完整 checklist 在 `docs/架構驗證環境CDK實作計畫.md` 的 Validation Checklist。最關鍵兩項：

1. `aws ec2 describe-instances` 顯示 EC2 的 `PublicIpAddress: null`（驗證在內網）
2. `/aws/lambda/crawler-sandbox-internal-lambda` 出現 `EC2 callback 200: {"saved": "/tmp/internal-callback/...", "size": ...}`（驗證內網 callback 鏈跑通）
3. `aws ec2 describe-instance-connect-endpoints` 顯示 EICE `State: create-complete`、附在 private subnet；`aws ec2-instance-connect ssh --instance-id <i-...>` 可登入（驗證唯一管理通道）
