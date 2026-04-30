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
  readonly privateSubnet: Subnet;
  readonly ec2Sg: SecurityGroup;
  readonly eiceSg: SecurityGroup;
  readonly lambdaVpcSg: SecurityGroup;
  readonly fargateSg: SecurityGroup;
  readonly bastionSg: SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    const { config, naming } = props;
    const az = config.availabilityZone;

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
        "Target EC2 callback server SG (inbound 8080 from lambda + bastion only, no outbound)",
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
      description: "Fargate crawler SG (outbound 443 to cbc.gov.tw + S3, IPv4-only)",
      allowAllOutbound: false,
    });

    this.bastionSg = new SecurityGroup(this, "BastionSg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("bastion-sg"),
      description:
        "Bastion (cloudflared) SG (inbound none; outbound IPv6 443 to Cloudflare + 8080 to EC2 + 53 DNS)",
      allowAllOutbound: false,
    });

    // ec2-sg inbound (SG ref → IPv4 + IPv6 traffic to that SG covered)
    this.ec2Sg.addIngressRule(
      this.lambdaVpcSg,
      Port.tcp(config.ec2CallbackPort),
      "Internal Lambda callback POST (dual-stack via SG ref)"
    );
    this.ec2Sg.addIngressRule(
      this.bastionSg,
      Port.tcp(config.ec2CallbackPort),
      "Bastion (cloudflared) callback POST (IPv6 via SG ref)"
    );
    this.ec2Sg.addIngressRule(
      this.eiceSg,
      Port.tcp(22),
      "SSH from EC2 Instance Connect Endpoint (IPv4)"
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

    // fargate-sg outbound (IPv4-only; cbc.gov.tw is IPv4-only)
    this.fargateSg.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "Crawl cbc.gov.tw + S3 over HTTPS (IPv4)"
    );

    // bastion-sg outbound (IPv6-only)
    this.bastionSg.addEgressRule(
      Peer.anyIpv6(),
      Port.tcp(443),
      "Cloudflare edge tunnel (IPv6 only)"
    );
    this.bastionSg.addEgressRule(
      this.ec2Sg,
      Port.tcp(config.ec2CallbackPort),
      "Forward to target EC2 callback server (IPv6 via SG ref)"
    );
    this.bastionSg.addEgressRule(
      Peer.anyIpv6(),
      Port.tcp(53),
      "DNS resolver TCP (IPv6)"
    );
    this.bastionSg.addEgressRule(
      Peer.anyIpv6(),
      Port.udp(53),
      "DNS resolver UDP (IPv6)"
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
    new CfnOutput(this, "EoigwIdOutput", { value: eoigw.ref });
    new CfnOutput(this, "EiceEndpointIdOutput", { value: eiceEndpoint.attrId });
    new CfnOutput(this, "EiceSecurityGroupIdOutput", {
      value: this.eiceSg.securityGroupId,
    });
    new CfnOutput(this, "BastionSecurityGroupIdOutput", {
      value: this.bastionSg.securityGroupId,
    });
  }
}
