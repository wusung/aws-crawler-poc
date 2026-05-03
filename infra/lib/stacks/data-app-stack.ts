import * as fs from "fs";
import * as path from "path";
import { Aws, CfnOutput, RemovalPolicy, Stack, StackProps, Tags } from "aws-cdk-lib";
import {
  AmazonLinuxCpuType,
  BlockDeviceVolume,
  CfnInstance,
  EbsDeviceVolumeType,
  Instance,
  InstanceType,
  MachineImage,
  SecurityGroup,
  Subnet,
  IVpc,
  UserData,
} from "aws-cdk-lib/aws-ec2";
import {
  Effect,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Bucket, BucketEncryption, BlockPublicAccess } from "aws-cdk-lib/aws-s3";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";
import { EnvConfig } from "../config/env-config";
import { Naming } from "../config/naming";

export interface DataAppStackProps extends StackProps {
  config: EnvConfig;
  naming: Naming;
  vpc: IVpc;
  privateSubnet: Subnet;
  ec2Sg: SecurityGroup;
}

export class DataAppStack extends Stack {
  readonly dataBucket: Bucket;
  readonly resultBucket: Bucket;
  readonly ec2Instance: Instance;
  readonly ec2Ipv6: string;

  constructor(scope: Construct, id: string, props: DataAppStackProps) {
    super(scope, id, props);

    const { config, naming, vpc, privateSubnet, ec2Sg } = props;

    this.dataBucket = new Bucket(this, "CrawlerDataBucket", {
      bucketName: naming.bucket("data", Aws.ACCOUNT_ID),
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      autoDeleteObjects: true,
      removalPolicy: RemovalPolicy.DESTROY,
      enforceSSL: true,
    });

    this.resultBucket = new Bucket(this, "ExecResultBucket", {
      bucketName: naming.bucket("exec-result", Aws.ACCOUNT_ID),
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      autoDeleteObjects: true,
      removalPolicy: RemovalPolicy.DESTROY,
      enforceSSL: true,
    });

    const webLogGroup = new LogGroup(this, "Ec2WebLogGroup", {
      logGroupName: config.webTriggerLogGroupName,
      retention: retentionFromDays(config.logRetentionDays),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const ec2Role = new Role(this, "Ec2InstanceRole", {
      roleName: naming.resource("ec2-role"),
      assumedBy: new ServicePrincipal("ec2.amazonaws.com"),
      description: "Sandbox EC2 callback server: S3 RW + CloudWatch Logs (no SSM)",
    });
    this.dataBucket.grantReadWrite(ec2Role);
    this.resultBucket.grantReadWrite(ec2Role);
    ec2Role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
          "logs:DescribeLogStreams",
        ],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:*`],
      })
    );
    ec2Role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          "ecs:RunTask",
          "ecs:ListTaskDefinitions",
          "ecs:DescribeTaskDefinition",
        ],
        resources: ["*"],
      })
    );
    ec2Role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          "ec2:DescribeSubnets",
          "ec2:DescribeSecurityGroups",
        ],
        resources: ["*"],
      })
    );
    ec2Role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["iam:PassRole"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "iam:PassedToService": "ecs-tasks.amazonaws.com",
          },
        },
      })
    );

    const userDataTemplate = fs.readFileSync(
      path.join(__dirname, "..", "ec2", "user-data.sh"),
      "utf-8"
    );
    const userDataScript = userDataTemplate
      .replace(/__AWS_REGION__/g, config.awsRegion)
      .replace(/__WEB_TRIGGER_PORT__/g, String(config.webTriggerPort))
      .replace(/__WEB_TRIGGER_LOG_GROUP__/g, webLogGroup.logGroupName)
      .replace(/__CLUSTER_NAME__/g, naming.resource("cluster"))
      .replace(/__TASK_FAMILY__/g, naming.resource("fargate-task"))
      .replace(/__PUBLIC_SUBNET_NAME__/g, naming.resource("public-subnet"))
      .replace(/__FARGATE_SG_NAME__/g, naming.resource("fargate-sg"))
      .replace(/__TARGET_URL__/g, config.crawlerTargetUrl)
      .replace(/__JOB_TYPE__/g, config.crawlerJobType)
      .replace(/__JOB_TIMEOUT_SECONDS__/g, String(config.crawlerJobTimeoutSeconds));
    const userData = UserData.custom(userDataScript);

    this.ec2Instance = new Instance(this, "CallbackInstance", {
      vpc,
      vpcSubnets: { subnets: [privateSubnet] },
      instanceType: new InstanceType(config.ec2InstanceType),
      machineImage: MachineImage.latestAmazonLinux2023({
        cpuType: AmazonLinuxCpuType.ARM_64,
      }),
      securityGroup: ec2Sg,
      role: ec2Role,
      userData,
      userDataCausesReplacement: true,
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: BlockDeviceVolume.ebs(config.ec2RootVolumeGiB, {
            volumeType: EbsDeviceVolumeType.GP3,
            deleteOnTermination: true,
            encrypted: true,
          }),
        },
      ],
      instanceName: naming.resource("ec2"),
    });

    // Add IPv6 GUA (L2 Instance doesn't expose ipv6AddressCount; use escape hatch)
    const cfnInstance = this.ec2Instance.node.defaultChild as CfnInstance;
    cfnInstance.ipv6AddressCount = 1;

    // AWS::EC2::Instance has no Ipv6Address return attribute; use AwsCustomResource
    // to read it back via DescribeInstances after launch.
    const ipv6Path =
      "Reservations.0.Instances.0.NetworkInterfaces.0.Ipv6Addresses.0.Ipv6Address";
    const ipv6Lookup = new AwsCustomResource(this, "Ec2Ipv6Lookup", {
      onCreate: {
        service: "EC2",
        action: "describeInstances",
        parameters: { InstanceIds: [this.ec2Instance.instanceId] },
        physicalResourceId: PhysicalResourceId.of(
          `${this.ec2Instance.instanceId}-ipv6`
        ),
        outputPaths: [ipv6Path],
      },
      onUpdate: {
        service: "EC2",
        action: "describeInstances",
        parameters: { InstanceIds: [this.ec2Instance.instanceId] },
        physicalResourceId: PhysicalResourceId.of(
          `${this.ec2Instance.instanceId}-ipv6`
        ),
        outputPaths: [ipv6Path],
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
    ipv6Lookup.node.addDependency(this.ec2Instance);

    this.ec2Ipv6 = ipv6Lookup.getResponseField(ipv6Path);

    new StringParameter(this, "DataBucketParam", {
      parameterName: naming.ssmPath("s3", "data-bucket"),
      stringValue: this.dataBucket.bucketName,
      description: "Crawler raw HTML bucket name",
    });
    new StringParameter(this, "ResultBucketParam", {
      parameterName: naming.ssmPath("s3", "result-bucket"),
      stringValue: this.resultBucket.bucketName,
      description: "Crawler exec-result bucket name (S3 trigger source)",
    });
    new StringParameter(this, "Ec2Ipv6Param", {
      parameterName: naming.ssmPath("ec2", "ipv6"),
      stringValue: this.ec2Ipv6,
      description: "Sandbox target EC2 IPv6 GUA (Internal Lambda callback target)",
    });
    new StringParameter(this, "Ec2InstanceIdParam", {
      parameterName: naming.ssmPath("ec2", "instance-id"),
      stringValue: this.ec2Instance.instanceId,
      description: "Sandbox target EC2 instance id",
    });

    Tags.of(this).add("StackComponent", "data-app");

    new CfnOutput(this, "DataBucketName", { value: this.dataBucket.bucketName });
    new CfnOutput(this, "ResultBucketName", { value: this.resultBucket.bucketName });
    new CfnOutput(this, "Ec2Ipv6", { value: this.ec2Ipv6 });
    new CfnOutput(this, "Ec2InstanceId", { value: this.ec2Instance.instanceId });
  }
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
