import { Stack, StackProps } from "aws-cdk-lib";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { EnvConfig } from "../config/env-config";
import { Naming } from "../config/naming";

export interface ConfigStackProps extends StackProps {
  config: EnvConfig;
  naming: Naming;
}

/**
 * Static SSM placeholders + crawler target URL.
 *
 * Bucket name and EC2 private IP parameters are intentionally created by the
 * stacks that own those resources (DataAppStack), to avoid placeholder values
 * leaking into Lambda env vars before the real values exist.
 */
export class ConfigStack extends Stack {
  constructor(scope: Construct, id: string, props: ConfigStackProps) {
    super(scope, id, props);

    const { config, naming } = props;

    const params: Array<{ key: string; value: string; description: string }> = [
      { key: "db/host", value: "unused", description: "RDS placeholder for sandbox" },
      { key: "db/port", value: "0", description: "RDS placeholder for sandbox" },
      { key: "db/username", value: "unused", description: "RDS placeholder for sandbox" },
      { key: "db/password", value: "unused", description: "RDS placeholder for sandbox (plain string, not SecureString)" },
      { key: "lambda/layer1-arn", value: "unused", description: "Lambda layer placeholder for sandbox" },
      { key: "aws/region", value: config.awsRegion, description: "Target AWS region" },
      { key: "crawler/target-url", value: config.crawlerTargetUrl, description: "Crawler sample URL (cbc.gov.tw)" },
    ];

    for (const p of params) {
      new StringParameter(this, `Param-${p.key.replace(/\//g, "-")}`, {
        parameterName: naming.ssmPath(p.key),
        stringValue: p.value,
        description: p.description,
      });
    }
  }
}
