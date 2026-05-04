import { CfnOutput, Fn, Stack, StackProps, Tags } from "aws-cdk-lib";
import {
  CfnEgressOnlyInternetGateway,
  CfnInstanceConnectEndpoint,
  CfnInternetGateway,
  CfnRoute,
  CfnRouteTable,
  CfnSubnet,
  CfnSubnetRouteTableAssociation,
  CfnVPC,
  CfnVPCCidrBlock,
  CfnVPCGatewayAttachment,
  GatewayVpcEndpoint,
  GatewayVpcEndpointAwsService,
  IVpc,
  Peer,
  Port,
  SecurityGroup,
  Subnet,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";
import { EnvConfig } from "../config/env-config";
import { Naming } from "../config/naming";

export interface NetworkStackProps extends StackProps {
  config: EnvConfig;
  naming: Naming;
}

export class NetworkStack extends Stack {
  readonly vpc: IVpc;
  readonly publicSubnet: Subnet;
  readonly publicSubnetB: Subnet;
  readonly privateSubnet: Subnet;
  readonly ec2Sg: SecurityGroup;
  readonly eiceSg: SecurityGroup;
  readonly lambdaVpcSg: SecurityGroup;
  readonly fargateSg: SecurityGroup;
  readonly albSg: SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    const { config, naming } = props;
    const az = config.availabilityZone;
    const azB = config.availabilityZoneB;

    // VPC IPv4 + AWS-allocated IPv6 /56 (dual-stack)
    const cfnVpc = new CfnVPC(this, "Vpc", {
      cidrBlock: config.vpcCidr,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      tags: [{ key: "Name", value: naming.resource("vpc") }],
    });

    const vpcIpv6Cidr = new CfnVPCCidrBlock(this, "VpcIpv6Cidr", {
      vpcId: cfnVpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });

    // Cut /56 into /64 subnets
    const subnetIpv6Cidrs = Fn.cidr(
      Fn.select(0, cfnVpc.attrIpv6CidrBlocks),
      256,
      "64"
    );
    const publicIpv6Cidr = Fn.select(0, subnetIpv6Cidrs);
    const privateIpv6Cidr = Fn.select(1, subnetIpv6Cidrs);

    // Internet Gateway (handles both IPv4 and IPv6 for public subnet)
    const igw = new CfnInternetGateway(this, "Igw", {
      tags: [{ key: "Name", value: naming.resource("igw") }],
    });
    new CfnVPCGatewayAttachment(this, "IgwAttach", {
      vpcId: cfnVpc.ref,
      internetGatewayId: igw.ref,
    });

    // Egress-Only IGW (free; private subnet IPv6 outbound, blocks all inbound)
    const eoigw = new CfnEgressOnlyInternetGateway(this, "Eoigw", {
      vpcId: cfnVpc.ref,
    });
    Tags.of(eoigw).add("Name", naming.resource("eoigw"));

    // Public subnet (dual-stack)
    const cfnPublicSubnet = new CfnSubnet(this, "PublicSubnet", {
      vpcId: cfnVpc.ref,
      cidrBlock: config.publicSubnetCidr,
      ipv6CidrBlock: publicIpv6Cidr,
      availabilityZone: az,
      mapPublicIpOnLaunch: false,
      assignIpv6AddressOnCreation: true,
      tags: [{ key: "Name", value: naming.resource("public-subnet") }],
    });
    cfnPublicSubnet.addDependency(vpcIpv6Cidr);

    const publicRouteTable = new CfnRouteTable(this, "PublicRouteTable", {
      vpcId: cfnVpc.ref,
      tags: [{ key: "Name", value: naming.resource("public-rt") }],
    });
    const publicDefaultRoute = new CfnRoute(this, "PublicDefaultRoute", {
      routeTableId: publicRouteTable.ref,
      destinationCidrBlock: "0.0.0.0/0",
      gatewayId: igw.ref,
    });
    publicDefaultRoute.addDependency(igw);

    const publicDefaultRouteV6 = new CfnRoute(this, "PublicDefaultRouteV6", {
      routeTableId: publicRouteTable.ref,
      destinationIpv6CidrBlock: "::/0",
      gatewayId: igw.ref,
    });
    publicDefaultRouteV6.addDependency(igw);

    new CfnSubnetRouteTableAssociation(this, "PublicSubnetRtAssoc", {
      subnetId: cfnPublicSubnet.ref,
      routeTableId: publicRouteTable.ref,
    });

    // Public subnet B (IPv4-only, ALB second-AZ requirement)
    const cfnPublicSubnetB = new CfnSubnet(this, "PublicSubnetB", {
      vpcId: cfnVpc.ref,
      cidrBlock: config.publicSubnetBCidr,
      availabilityZone: azB,
      mapPublicIpOnLaunch: false,
      tags: [{ key: "Name", value: naming.resource("public-subnet-b") }],
    });

    new CfnSubnetRouteTableAssociation(this, "PublicSubnetBRtAssoc", {
      subnetId: cfnPublicSubnetB.ref,
      routeTableId: publicRouteTable.ref,
    });

    // Private subnet (dual-stack)
    const cfnPrivateSubnet = new CfnSubnet(this, "PrivateSubnet", {
      vpcId: cfnVpc.ref,
      cidrBlock: config.privateSubnetCidr,
      ipv6CidrBlock: privateIpv6Cidr,
      availabilityZone: az,
      mapPublicIpOnLaunch: false,
      assignIpv6AddressOnCreation: true,
      tags: [{ key: "Name", value: naming.resource("private-subnet") }],
    });
    cfnPrivateSubnet.addDependency(vpcIpv6Cidr);

    const privateRouteTable = new CfnRouteTable(this, "PrivateRouteTable", {
      vpcId: cfnVpc.ref,
      tags: [{ key: "Name", value: naming.resource("private-rt") }],
    });
    new CfnSubnetRouteTableAssociation(this, "PrivateSubnetRtAssoc", {
      subnetId: cfnPrivateSubnet.ref,
      routeTableId: privateRouteTable.ref,
    });

    new CfnRoute(this, "PrivateDefaultRouteV6", {
      routeTableId: privateRouteTable.ref,
      destinationIpv6CidrBlock: "::/0",
      egressOnlyInternetGatewayId: eoigw.ref,
    });

    // fromVpcAttributes 要求每類 subnet 數 == AZ 數的倍數；private subnet 只有一個 AZ，
    // 所以這裡只列主 AZ（az）。publicSubnetB（azB）由 AlbStack 透過明確 subnets array 注入，
    // ALB construct 從 Subnet 物件本身拿 AZ 資訊，不走 vpc.selectSubnets。
    this.vpc = Vpc.fromVpcAttributes(this, "VpcRef", {
      vpcId: cfnVpc.ref,
      vpcCidrBlock: config.vpcCidr,
      availabilityZones: [az],
      publicSubnetIds: [cfnPublicSubnet.ref],
      publicSubnetRouteTableIds: [publicRouteTable.ref],
      isolatedSubnetIds: [cfnPrivateSubnet.ref],
      isolatedSubnetRouteTableIds: [privateRouteTable.ref],
    });

    this.publicSubnet = Subnet.fromSubnetAttributes(this, "PublicSubnetRef", {
      subnetId: cfnPublicSubnet.ref,
      availabilityZone: az,
      routeTableId: publicRouteTable.ref,
    }) as Subnet;
    this.publicSubnetB = Subnet.fromSubnetAttributes(this, "PublicSubnetBRef", {
      subnetId: cfnPublicSubnetB.ref,
      availabilityZone: azB,
      routeTableId: publicRouteTable.ref,
    }) as Subnet;
    this.privateSubnet = Subnet.fromSubnetAttributes(this, "PrivateSubnetRef", {
      subnetId: cfnPrivateSubnet.ref,
      availabilityZone: az,
      routeTableId: privateRouteTable.ref,
    }) as Subnet;

    new GatewayVpcEndpoint(this, "S3GwEndpoint", {
      vpc: this.vpc,
      service: GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnets: [this.privateSubnet] }],
    });

    // Security groups
    this.ec2Sg = new SecurityGroup(this, "Ec2Sg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("ec2-sg"),
      description:
        "Target EC2 callback server SG (inbound 8080 from lambda only, no outbound)",
      allowAllOutbound: false,
    });

    this.eiceSg = new SecurityGroup(this, "EiceSg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("eice-sg"),
      description:
        "EC2 Instance Connect Endpoint SG (outbound SSH to private EC2)",
      allowAllOutbound: false,
    });

    this.lambdaVpcSg = new SecurityGroup(this, "LambdaVpcSg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("lambda-vpc-sg"),
      description:
        "Internal Lambda SG (outbound IPv6 8080 to EC2 + 443 for S3 GW endpoint, dual-stack)",
      allowAllOutbound: false,
    });

    this.fargateSg = new SecurityGroup(this, "FargateSg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("fargate-sg"),
      description: "Fargate crawler SG (outbound 443 to internet + S3, dual-stack)",
      allowAllOutbound: false,
    });

    this.albSg = new SecurityGroup(this, "AlbSg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("alb-sg"),
      description: "Public ALB SG (inbound listener port from albAllowedCidrs, outbound web-trigger to EC2)",
      allowAllOutbound: false,
    });

    for (const cidr of config.albAllowedCidrs) {
      this.albSg.addIngressRule(
        Peer.ipv4(cidr),
        Port.tcp(config.albListenerPort),
        `ALB listener from ${cidr}`
      );
    }
    this.albSg.addEgressRule(
      this.ec2Sg,
      Port.tcp(config.webTriggerPort),
      "ALB to EC2 web-trigger"
    );

    // ec2-sg inbound (SG ref → IPv4 + IPv6 traffic to that SG covered)
    this.ec2Sg.addIngressRule(
      this.lambdaVpcSg,
      Port.tcp(config.ec2CallbackPort),
      "Internal Lambda callback POST (dual-stack via SG ref)"
    );
    this.ec2Sg.addIngressRule(
      this.albSg,
      Port.tcp(config.webTriggerPort),
      "ALB to EC2 web-trigger"
    );
    this.ec2Sg.addIngressRule(
      this.eiceSg,
      Port.tcp(22),
      "SSH from EC2 Instance Connect Endpoint (IPv4)"
    );

    // ec2-sg outbound: web-trigger needs DNS + AWS API endpoints (ECS RunTask, CloudWatch Logs)
    // and AL2023 dnf needs S3 dualstack mirror. No NAT, so IPv4 effectively only reaches S3 via
    // Gateway Endpoint; IPv6 reaches AWS dualstack endpoints via EOIGW.
    this.ec2Sg.addEgressRule(
      Peer.ipv4(config.vpcCidr),
      Port.udp(53),
      "DNS to AmazonProvidedDNS (.2 resolver)"
    );
    this.ec2Sg.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "AWS service endpoints HTTPS IPv4 (effective: S3 via Gateway Endpoint, no NAT)"
    );
    this.ec2Sg.addEgressRule(
      Peer.anyIpv6(),
      Port.tcp(443),
      "AWS service endpoints HTTPS IPv6 via EOIGW"
    );

    // eice-sg outbound to ec2-sg port 22 (IPv4)
    this.eiceSg.addEgressRule(
      this.ec2Sg,
      Port.tcp(22),
      "SSH to target EC2 callback server"
    );

    // lambda-vpc-sg outbound (dual-stack)
    this.lambdaVpcSg.addEgressRule(
      this.ec2Sg,
      Port.tcp(config.ec2CallbackPort),
      "POST to target EC2 callback server (dual-stack via SG ref)"
    );
    this.lambdaVpcSg.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "S3 Gateway Endpoint HTTPS (IPv4)"
    );
    this.lambdaVpcSg.addEgressRule(
      Peer.anyIpv6(),
      Port.tcp(443),
      "S3 Gateway Endpoint HTTPS (IPv6)"
    );

    // fargate-sg outbound (dual-stack HTTPS for public crawl and AWS endpoints)
    this.fargateSg.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "Crawl target + S3 over HTTPS (IPv4)"
    );
    this.fargateSg.addEgressRule(
      Peer.anyIpv6(),
      Port.tcp(443),
      "Crawl target + S3 over HTTPS (IPv6)"
    );

    const eiceEndpoint = new CfnInstanceConnectEndpoint(this, "Ec2InstanceConnectEndpoint", {
      preserveClientIp: false,
      securityGroupIds: [this.eiceSg.securityGroupId],
      subnetId: this.privateSubnet.subnetId,
      tags: [{ key: "Name", value: naming.resource("eice") }],
    });

    Tags.of(this).add("StackComponent", "network");

    new CfnOutput(this, "VpcIdOutput", { value: cfnVpc.ref });
    new CfnOutput(this, "VpcIpv6CidrOutput", {
      value: Fn.select(0, cfnVpc.attrIpv6CidrBlocks),
    });
    new CfnOutput(this, "PrivateSubnetIdOutput", { value: cfnPrivateSubnet.ref });
    new CfnOutput(this, "PublicSubnetIdOutput", { value: cfnPublicSubnet.ref });
    new CfnOutput(this, "PublicSubnetBIdOutput", { value: cfnPublicSubnetB.ref });
    new CfnOutput(this, "EoigwIdOutput", { value: eoigw.ref });
    new CfnOutput(this, "EiceEndpointIdOutput", { value: eiceEndpoint.attrId });
    new CfnOutput(this, "EiceSecurityGroupIdOutput", {
      value: this.eiceSg.securityGroupId,
    });
  }
}
