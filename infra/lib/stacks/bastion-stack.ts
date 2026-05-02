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
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";
import { EnvConfig } from "../config/env-config";
import { Naming } from "../config/naming";

export interface BastionStackProps extends StackProps {
  config: EnvConfig;
  naming: Naming;
  vpc: IVpc;
  publicSubnet: Subnet;
  bastionSg: SecurityGroup;
}

/**
 * BastionStack: jumpbox EC2 in public subnet, IPv6-only ENI, no Public IPv4.
 * Runs cloudflared as a systemd unit, fetching the tunnel token from
 * SSM SecureString at boot. Outbound 443 IPv6 to Cloudflare edge; inbound: none.
 *
 * Pre-deploy: aws ssm put-parameter --type SecureString
 *   --name /<project>/<env>/cloudflare/tunnel-token --value <token>
 */
export class BastionStack extends Stack {
  readonly instance: Instance;

  constructor(scope: Construct, id: string, props: BastionStackProps) {
    super(scope, id, props);

    const { config, naming, vpc, publicSubnet, bastionSg } = props;

    const tunnelTokenParamName = naming.ssmPath("cloudflare", "tunnel-token");
    const tunnelTokenParamArn = `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${tunnelTokenParamName}`;

    const logGroupName = `/${config.projectName}/${config.environmentName}/bastion/cloudflared`;
    const logGroup = new LogGroup(this, "BastionCloudflaredLog", {
      logGroupName,
      retention: retentionFromDays(config.logRetentionDays),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const role = new Role(this, "BastionRole", {
      roleName: naming.resource("bastion-role"),
      assumedBy: new ServicePrincipal("ec2.amazonaws.com"),
      description: "Bastion (cloudflared) IAM: SSM read tunnel-token + CW Logs write",
    });

    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [tunnelTokenParamArn],
      })
    );

    // SSM SecureString uses AWS-managed key alias/aws/ssm; need kms:Decrypt
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["kms:Decrypt"],
        resources: [
          `arn:${Aws.PARTITION}:kms:${Aws.REGION}:${Aws.ACCOUNT_ID}:alias/aws/ssm`,
        ],
        conditions: {
          StringEquals: {
            "kms:ViaService": `ssm.${Aws.REGION}.amazonaws.com`,
          },
        },
      })
    );

    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
          "logs:DescribeLogStreams",
        ],
        resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
      })
    );

    const userDataTemplate = fs.readFileSync(
      path.join(__dirname, "..", "ec2", "bastion-user-data.sh"),
      "utf-8"
    );
    const userDataScript = userDataTemplate
      .replace(/__REGION__/g, config.awsRegion)
      .replace(/__TUNNEL_TOKEN_PARAM__/g, tunnelTokenParamName)
      .replace(/__LOG_GROUP__/g, logGroupName);
    const userData = UserData.custom(userDataScript);

    this.instance = new Instance(this, "BastionInstance", {
      vpc,
      vpcSubnets: { subnets: [publicSubnet] },
      instanceType: new InstanceType(config.bastionInstanceType),
      machineImage: MachineImage.latestAmazonLinux2023({
        cpuType: AmazonLinuxCpuType.ARM_64,
      }),
      securityGroup: bastionSg,
      role,
      userData,
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: BlockDeviceVolume.ebs(config.bastionRootVolumeGiB, {
            volumeType: EbsDeviceVolumeType.GP3,
            deleteOnTermination: true,
            encrypted: true,
          }),
        },
      ],
      instanceName: naming.resource("bastion"),
      allowAllOutbound: false,
    });

    // IPv6-only ENI: add IPv6 GUA, do NOT auto-assign Public IPv4
    // (subnet has mapPublicIpOnLaunch: false, so Public IPv4 is not assigned by default)
    const cfnInstance = this.instance.node.defaultChild as CfnInstance;
    cfnInstance.ipv6AddressCount = 1;

    // AWS::EC2::Instance has no Ipv6Address return attribute; query via SDK
    const ipv6Path =
      "Reservations.0.Instances.0.NetworkInterfaces.0.Ipv6Addresses.0.Ipv6Address";
    const ipv6Lookup = new AwsCustomResource(this, "BastionIpv6Lookup", {
      onCreate: {
        service: "EC2",
        action: "describeInstances",
        parameters: { InstanceIds: [this.instance.instanceId] },
        physicalResourceId: PhysicalResourceId.of(
          `${this.instance.instanceId}-ipv6`
        ),
        outputPaths: [ipv6Path],
      },
      onUpdate: {
        service: "EC2",
        action: "describeInstances",
        parameters: { InstanceIds: [this.instance.instanceId] },
        physicalResourceId: PhysicalResourceId.of(
          `${this.instance.instanceId}-ipv6`
        ),
        outputPaths: [ipv6Path],
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
    });
    ipv6Lookup.node.addDependency(this.instance);

    const bastionIpv6 = ipv6Lookup.getResponseField(ipv6Path);

    Tags.of(this).add("StackComponent", "bastion");

    new CfnOutput(this, "BastionInstanceId", { value: this.instance.instanceId });
    new CfnOutput(this, "BastionIpv6", { value: bastionIpv6 });
    new CfnOutput(this, "CloudflareTunnelHostnameHint", {
      value: config.cloudflareTunnelHostname,
      description: "Configure this hostname's ingress in Cloudflare Zero Trust dashboard → http://[<Ec2Ipv6>]:8080",
    });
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
