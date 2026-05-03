import * as path from "path";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  Tags,
} from "aws-cdk-lib";
import { SecurityGroup, Subnet, IVpc, SubnetType } from "aws-cdk-lib/aws-ec2";
import { DockerImageAsset, Platform } from "aws-cdk-lib/aws-ecr-assets";
import {
  Cluster,
  ContainerImage,
  CpuArchitecture,
  FargateTaskDefinition,
  LogDrivers,
  OperatingSystemFamily,
} from "aws-cdk-lib/aws-ecs";
import { EventField, Rule, Schedule } from "aws-cdk-lib/aws-events";
import { EcsTask } from "aws-cdk-lib/aws-events-targets";
import { CfnFunction, Code, Function as LambdaFunctionCtor, Runtime } from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Bucket, EventType, IBucket } from "aws-cdk-lib/aws-s3";
import { LambdaDestination } from "aws-cdk-lib/aws-s3-notifications";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { EnvConfig } from "../config/env-config";
import { Naming } from "../config/naming";

export interface ComputeCrawlerStackProps extends StackProps {
  config: EnvConfig;
  naming: Naming;
  vpc: IVpc;
  publicSubnet: Subnet;
  privateSubnet: Subnet;
  lambdaVpcSg: SecurityGroup;
  fargateSg: SecurityGroup;
  dataBucketName: string;
  resultBucketName: string;
}

export class ComputeCrawlerStack extends Stack {
  constructor(scope: Construct, id: string, props: ComputeCrawlerStackProps) {
    super(scope, id, props);

    const {
      config,
      naming,
      vpc,
      publicSubnet,
      privateSubnet,
      lambdaVpcSg,
      fargateSg,
      dataBucketName,
      resultBucketName,
    } = props;

    // Decoupled from data-app stack: read EC2 IPv6 GUA via SSM dynamic reference
    // (data-app writes naming.ssmPath("ec2", "ipv6")). Avoids cross-stack export
    // that blocks EC2 instance replacement when consumer stack still imports the
    // old physical id via Fn::ImportValue.
    const ec2Ipv6 = StringParameter.valueForStringParameter(
      this,
      naming.ssmPath("ec2", "ipv6")
    );

    const dataBucket: IBucket = Bucket.fromBucketName(this, "DataBucketRef", dataBucketName);
    const resultBucket: IBucket = Bucket.fromBucketName(this, "ResultBucketRef", resultBucketName);

    const runtime = lambdaRuntimeFromString(config.lambdaRuntime);

    const publicLambdaName = naming.resource("public-lambda");
    const publicLambdaLog = new LogGroup(this, "PublicLambdaLog", {
      logGroupName: `/aws/lambda/${publicLambdaName}`,
      retention: retentionFromDays(config.logRetentionDays),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const publicLambda = new LambdaFunctionCtor(this, "PublicLambda", {
      functionName: publicLambdaName,
      runtime,
      handler: "index.lambda_handler",
      code: Code.fromAsset(path.join(__dirname, "..", "lambda", "public-crawler")),
      timeout: Duration.seconds(config.publicLambdaTimeoutSeconds),
      memorySize: config.publicLambdaMemoryMiB,
      environment: {
        TARGET_URL: config.crawlerTargetUrl,
        DATA_BUCKET: dataBucket.bucketName,
        RESULT_BUCKET: resultBucket.bucketName,
      },
      logGroup: publicLambdaLog,
    });
    dataBucket.grantPut(publicLambda);
    resultBucket.grantPut(publicLambda);

    const internalLambdaName = naming.resource("internal-lambda");
    const internalLambdaLog = new LogGroup(this, "InternalLambdaLog", {
      logGroupName: `/aws/lambda/${internalLambdaName}`,
      retention: retentionFromDays(config.logRetentionDays),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const internalLambda = new LambdaFunctionCtor(this, "InternalLambda", {
      functionName: internalLambdaName,
      runtime,
      handler: "index.lambda_handler",
      code: Code.fromAsset(path.join(__dirname, "..", "lambda", "internal-callback")),
      timeout: Duration.seconds(config.internalLambdaTimeoutSeconds),
      memorySize: config.internalLambdaMemoryMiB,
      environment: {
        EC2_IPV6: ec2Ipv6,
        EC2_CALLBACK_PORT: String(config.ec2CallbackPort),
      },
      vpc,
      vpcSubnets: { subnets: [privateSubnet] },
      securityGroups: [lambdaVpcSg],
      logGroup: internalLambdaLog,
      allowPublicSubnet: false,
    });

    // Enable IPv6 on Lambda ENI (no L2 prop; escape hatch on CfnFunction.VpcConfig)
    const cfnInternalLambda = internalLambda.node.defaultChild as CfnFunction;
    cfnInternalLambda.addPropertyOverride(
      "VpcConfig.Ipv6AllowedForDualStack",
      true
    );

    resultBucket.grantRead(internalLambda);

    resultBucket.addEventNotification(
      EventType.OBJECT_CREATED_PUT,
      new LambdaDestination(internalLambda)
    );

    const fargateImage = new DockerImageAsset(this, "FargateImage", {
      directory: path.join(__dirname, "..", "fargate"),
      platform: Platform.LINUX_AMD64,
    });

    const cluster = new Cluster(this, "Cluster", {
      vpc,
      clusterName: naming.resource("cluster"),
    });

    const taskDefName = naming.resource("fargate-task");
    const fargateLog = new LogGroup(this, "FargateLog", {
      logGroupName: `/ecs/${taskDefName}`,
      retention: retentionFromDays(config.logRetentionDays),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const taskDef = new FargateTaskDefinition(this, "FargateTaskDef", {
      family: taskDefName,
      cpu: config.ecsTaskCpu,
      memoryLimitMiB: config.ecsTaskMemoryMiB,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.X86_64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
    });
    dataBucket.grantPut(taskDef.taskRole);
    resultBucket.grantPut(taskDef.taskRole);
    taskDef.addContainer("CrawlerContainer", {
      containerName: "crawler",
      image: ContainerImage.fromDockerImageAsset(fargateImage),
      essential: true,
      environment: {
        S3_FILE_BUCKET: dataBucket.bucketName,
        S3_RESULT_BUCKET: resultBucket.bucketName,
        TARGET_URL: config.crawlerTargetUrl,
        JOB_TYPE: config.crawlerJobType,
        TRIGGER_TYPE: "schedule",
        JOB_ID: "scheduled-run",
        JOB_TIMEOUT_SECONDS: String(config.crawlerJobTimeoutSeconds),
        REQUESTED_BY: "system-scheduler",
      },
      logging: LogDrivers.awsLogs({
        streamPrefix: "fargate",
        logGroup: fargateLog,
      }),
    });

    new Rule(this, "DailyTriggerRule", {
      ruleName: naming.resource("daily-trigger"),
      schedule: Schedule.expression(config.ecsScheduleExpression),
      targets: [
        new EcsTask({
          cluster,
          taskDefinition: taskDef,
          subnetSelection: { subnetType: SubnetType.PUBLIC },
          securityGroups: [fargateSg],
          assignPublicIp: true,
          containerOverrides: [
            {
              containerName: "crawler",
              environment: [
                { name: "JOB_TYPE", value: config.crawlerJobType },
                { name: "TRIGGER_TYPE", value: "schedule" },
                { name: "JOB_ID", value: EventField.time },
                { name: "TARGET_URL", value: config.crawlerTargetUrl },
                { name: "JOB_TIMEOUT_SECONDS", value: String(config.crawlerJobTimeoutSeconds) },
                { name: "REQUESTED_BY", value: "system-scheduler" },
              ],
            },
          ],
        }),
      ],
      description: "Daily ECS crawler trigger",
    });

    Tags.of(this).add("StackComponent", "compute-crawler");

    new CfnOutput(this, "PublicLambdaName", { value: publicLambda.functionName });
    new CfnOutput(this, "InternalLambdaName", { value: internalLambda.functionName });
    new CfnOutput(this, "FargateClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "FargateTaskDefinitionFamily", { value: taskDef.family });
    new CfnOutput(this, "FargateRunSubnetId", { value: publicSubnet.subnetId });
    new CfnOutput(this, "FargateRunSecurityGroupId", { value: fargateSg.securityGroupId });
  }
}

function lambdaRuntimeFromString(s: string): Runtime {
  const map: Record<string, Runtime> = {
    "python3.11": Runtime.PYTHON_3_11,
    "python3.12": Runtime.PYTHON_3_12,
    "python3.13": Runtime.PYTHON_3_13,
  };
  const r = map[s];
  if (!r) {
    throw new Error(`Unsupported lambdaRuntime: ${s}`);
  }
  return r;
}

function retentionFromDays(days: number): RetentionDays {
  const map: Record<number, RetentionDays> = {
    1: RetentionDays.ONE_DAY,
    3: RetentionDays.THREE_DAYS,
    5: RetentionDays.FIVE_DAYS,
    7: RetentionDays.ONE_WEEK,
    14: RetentionDays.TWO_WEEKS,
    30: RetentionDays.ONE_MONTH,
    60: RetentionDays.TWO_MONTHS,
    90: RetentionDays.THREE_MONTHS,
  };
  const r = map[days];
  if (!r) {
    throw new Error(`Unsupported logRetentionDays: ${days}`);
  }
  return r;
}
