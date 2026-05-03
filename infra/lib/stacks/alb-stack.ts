import { CfnOutput, Duration, Stack, StackProps, Tags } from "aws-cdk-lib";
import { IVpc, SecurityGroup, Subnet } from "aws-cdk-lib/aws-ec2";
import {
  ApplicationListener,
  ApplicationLoadBalancer,
  ApplicationProtocol,
  ApplicationTargetGroup,
  ListenerAction,
  Protocol,
  TargetType,
} from "aws-cdk-lib/aws-elasticloadbalancingv2";
import { InstanceIdTarget } from "aws-cdk-lib/aws-elasticloadbalancingv2-targets";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { EnvConfig } from "../config/env-config";
import { Naming } from "../config/naming";

export interface AlbStackProps extends StackProps {
  config: EnvConfig;
  naming: Naming;
  vpc: IVpc;
  publicSubnets: Subnet[];
  albSg: SecurityGroup;
}

export class AlbStack extends Stack {
  readonly alb: ApplicationLoadBalancer;
  readonly listener: ApplicationListener;
  readonly targetGroup: ApplicationTargetGroup;

  constructor(scope: Construct, id: string, props: AlbStackProps) {
    super(scope, id, props);

    const { config, naming, vpc, publicSubnets, albSg } = props;

    // Resolve EC2 instance id via SSM dynamic reference (written by data-app stack).
    // Decouples alb stack from a cross-stack export — when EC2 is replaced (instance
    // id changes), data-app rewrites SSM and a subsequent alb deploy picks it up
    // without a Fn::ImportValue cycle that would block the EC2 replacement.
    const instanceId = StringParameter.valueForStringParameter(
      this,
      naming.ssmPath("ec2", "instance-id")
    );

    this.alb = new ApplicationLoadBalancer(this, "Alb", {
      vpc,
      vpcSubnets: { subnets: publicSubnets },
      internetFacing: true,
      securityGroup: albSg,
      loadBalancerName: naming.resource("alb"),
    });

    this.targetGroup = new ApplicationTargetGroup(this, "WebTriggerTg", {
      vpc,
      targetGroupName: naming.resource("web-tg"),
      targetType: TargetType.INSTANCE,
      protocol: ApplicationProtocol.HTTP,
      port: config.webTriggerPort,
      targets: [new InstanceIdTarget(instanceId, config.webTriggerPort)],
      healthCheck: {
        path: "/health",
        protocol: Protocol.HTTP,
        port: String(config.webTriggerPort),
        healthyHttpCodes: "200",
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
      deregistrationDelay: Duration.seconds(10),
    });

    this.listener = this.alb.addListener("HttpListener", {
      port: config.albListenerPort,
      protocol: ApplicationProtocol.HTTP,
      defaultAction: ListenerAction.forward([this.targetGroup]),
    });

    Tags.of(this).add("StackComponent", "alb");

    new CfnOutput(this, "AlbDnsName", { value: this.alb.loadBalancerDnsName });
    new CfnOutput(this, "AlbArn", { value: this.alb.loadBalancerArn });
    new CfnOutput(this, "WebTriggerHealthUrl", {
      value: `http://${this.alb.loadBalancerDnsName}/health`,
    });
    new CfnOutput(this, "WebTriggerCrawlUrl", {
      value: `http://${this.alb.loadBalancerDnsName}/crawl`,
    });
  }
}
