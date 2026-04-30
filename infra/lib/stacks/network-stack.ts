import { CfnOutput, Stack, StackProps, Tags } from "aws-cdk-lib";
import {
  CfnInternetGateway,
  CfnRoute,
  CfnRouteTable,
  CfnSubnet,
  CfnSubnetRouteTableAssociation,
  CfnVPC,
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
  readonly lambdaVpcSg: SecurityGroup;
  readonly fargateSg: SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    const { config, naming } = props;
    const az = config.availabilityZone;

    const cfnVpc = new CfnVPC(this, "Vpc", {
      cidrBlock: config.vpcCidr,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      tags: [{ key: "Name", value: naming.resource("vpc") }],
    });

    const igw = new CfnInternetGateway(this, "Igw", {
      tags: [{ key: "Name", value: naming.resource("igw") }],
    });
    new CfnVPCGatewayAttachment(this, "IgwAttach", {
      vpcId: cfnVpc.ref,
      internetGatewayId: igw.ref,
    });

    const cfnPublicSubnet = new CfnSubnet(this, "PublicSubnet", {
      vpcId: cfnVpc.ref,
      cidrBlock: config.publicSubnetCidr,
      availabilityZone: az,
      mapPublicIpOnLaunch: false,
      tags: [{ key: "Name", value: naming.resource("public-subnet") }],
    });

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
    new CfnSubnetRouteTableAssociation(this, "PublicSubnetRtAssoc", {
      subnetId: cfnPublicSubnet.ref,
      routeTableId: publicRouteTable.ref,
    });

    const cfnPrivateSubnet = new CfnSubnet(this, "PrivateSubnet", {
      vpcId: cfnVpc.ref,
      cidrBlock: config.privateSubnetCidr,
      availabilityZone: az,
      mapPublicIpOnLaunch: false,
      tags: [{ key: "Name", value: naming.resource("private-subnet") }],
    });

    const privateRouteTable = new CfnRouteTable(this, "PrivateRouteTable", {
      vpcId: cfnVpc.ref,
      tags: [{ key: "Name", value: naming.resource("private-rt") }],
    });
    new CfnSubnetRouteTableAssociation(this, "PrivateSubnetRtAssoc", {
      subnetId: cfnPrivateSubnet.ref,
      routeTableId: privateRouteTable.ref,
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

    this.ec2Sg = new SecurityGroup(this, "Ec2Sg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("ec2-sg"),
      description: "EC2 callback server SG (inbound 8080 from lambda only, no outbound)",
      allowAllOutbound: false,
    });

    this.lambdaVpcSg = new SecurityGroup(this, "LambdaVpcSg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("lambda-vpc-sg"),
      description: "Internal Lambda SG (outbound 8080 to EC2 + 443 for S3 GW endpoint)",
      allowAllOutbound: false,
    });

    this.fargateSg = new SecurityGroup(this, "FargateSg", {
      vpc: this.vpc,
      securityGroupName: naming.resource("fargate-sg"),
      description: "Fargate crawler SG (outbound 443 to cbc.gov.tw + S3)",
      allowAllOutbound: false,
    });

    this.ec2Sg.addIngressRule(
      this.lambdaVpcSg,
      Port.tcp(config.ec2CallbackPort),
      "Internal Lambda callback POST"
    );
    this.lambdaVpcSg.addEgressRule(
      this.ec2Sg,
      Port.tcp(config.ec2CallbackPort),
      "POST to EC2 callback server"
    );
    this.lambdaVpcSg.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "S3 Gateway Endpoint (HTTPS)"
    );
    this.fargateSg.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "Crawl cbc.gov.tw + S3 over HTTPS"
    );

    Tags.of(this).add("StackComponent", "network");

    new CfnOutput(this, "VpcIdOutput", { value: cfnVpc.ref });
    new CfnOutput(this, "PrivateSubnetIdOutput", { value: cfnPrivateSubnet.ref });
    new CfnOutput(this, "PublicSubnetIdOutput", { value: cfnPublicSubnet.ref });
  }
}
