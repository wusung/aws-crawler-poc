import { Node } from "constructs";

export interface EnvConfig {
  environmentName: string;
  projectName: string;
  awsRegion: string;
  vpcCidr: string;
  publicSubnetCidr: string;
  publicSubnetBCidr: string;
  privateSubnetCidr: string;
  availabilityZone: string;
  availabilityZoneB: string;
  ec2InstanceType: string;
  ec2RootVolumeGiB: number;
  ec2CallbackPort: number;
  lambdaRuntime: string;
  publicLambdaTimeoutSeconds: number;
  publicLambdaMemoryMiB: number;
  internalLambdaTimeoutSeconds: number;
  internalLambdaMemoryMiB: number;
  lambdaScheduleExpression: string;
  ecsScheduleExpression: string;
  ecsTaskCpu: number;
  ecsTaskMemoryMiB: number;
  crawlerJobType: string;
  crawlerJobTimeoutSeconds: number;
  crawlerTargetUrl: string;
  webTriggerPort: number;
  webTriggerLogGroupName: string;
  albListenerPort: number;
  albAllowedCidrs: string[];
  logRetentionDays: number;
}

const REQUIRED_KEYS: (keyof EnvConfig)[] = [
  "environmentName",
  "projectName",
  "awsRegion",
  "vpcCidr",
  "publicSubnetCidr",
  "publicSubnetBCidr",
  "privateSubnetCidr",
  "availabilityZone",
  "availabilityZoneB",
  "ec2InstanceType",
  "ec2RootVolumeGiB",
  "ec2CallbackPort",
  "lambdaRuntime",
  "publicLambdaTimeoutSeconds",
  "publicLambdaMemoryMiB",
  "internalLambdaTimeoutSeconds",
  "internalLambdaMemoryMiB",
  "lambdaScheduleExpression",
  "ecsScheduleExpression",
  "ecsTaskCpu",
  "ecsTaskMemoryMiB",
  "crawlerJobType",
  "crawlerJobTimeoutSeconds",
  "crawlerTargetUrl",
  "webTriggerPort",
  "webTriggerLogGroupName",
  "albListenerPort",
  "albAllowedCidrs",
  "logRetentionDays",
];

export function loadEnvConfig(node: Node): EnvConfig {
  const cfg: Partial<EnvConfig> = {};
  for (const key of REQUIRED_KEYS) {
    const v = node.tryGetContext(key);
    if (v === undefined || v === null || v === "") {
      throw new Error(`Missing required cdk.context.json key: ${key}`);
    }
    (cfg as Record<string, unknown>)[key] = v;
  }
  return cfg as EnvConfig;
}
