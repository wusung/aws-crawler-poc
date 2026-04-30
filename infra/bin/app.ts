#!/usr/bin/env node
import { App, Tags } from "aws-cdk-lib";
import { loadEnvConfig } from "../lib/config/env-config";
import { Naming } from "../lib/config/naming";
import { ConfigStack } from "../lib/stacks/config-stack";
import { NetworkStack } from "../lib/stacks/network-stack";
import { DataAppStack } from "../lib/stacks/data-app-stack";
import { ComputeCrawlerStack } from "../lib/stacks/compute-crawler-stack";
import { BastionStack } from "../lib/stacks/bastion-stack";

const app = new App();
const config = loadEnvConfig(app.node);
const naming = new Naming(config.projectName, config.environmentName);

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: config.awsRegion,
};

const stackName = (component: string): string => naming.resource(component);

const configStack = new ConfigStack(app, stackName("config"), {
  env,
  config,
  naming,
  description: "SSM placeholders + crawler target URL",
});

const networkStack = new NetworkStack(app, stackName("network"), {
  env,
  config,
  naming,
  description:
    "Dual-stack VPC, subnets, IGW, EOIGW, S3 Gateway Endpoint, SGs (incl. bastion-sg), EICE",
});

const dataAppStack = new DataAppStack(app, stackName("data-app"), {
  env,
  config,
  naming,
  vpc: networkStack.vpc,
  privateSubnet: networkStack.privateSubnet,
  ec2Sg: networkStack.ec2Sg,
  description:
    "Target EC2 callback server (private subnet, dual-stack, IPv6 GUA) + S3 buckets",
});
dataAppStack.addDependency(networkStack);
dataAppStack.addDependency(configStack);

const computeCrawlerStack = new ComputeCrawlerStack(app, stackName("compute-crawler"), {
  env,
  config,
  naming,
  vpc: networkStack.vpc,
  publicSubnet: networkStack.publicSubnet,
  privateSubnet: networkStack.privateSubnet,
  lambdaVpcSg: networkStack.lambdaVpcSg,
  fargateSg: networkStack.fargateSg,
  dataBucketName: dataAppStack.dataBucket.bucketName,
  resultBucketName: dataAppStack.resultBucket.bucketName,
  ec2Ipv6: dataAppStack.ec2Ipv6,
  description:
    "Public/Internal Lambda (VPC dual-stack IPv6 callback) + Fargate crawler chain",
});
computeCrawlerStack.addDependency(dataAppStack);
computeCrawlerStack.addDependency(networkStack);

const bastionStack = new BastionStack(app, stackName("bastion"), {
  env,
  config,
  naming,
  vpc: networkStack.vpc,
  publicSubnet: networkStack.publicSubnet,
  bastionSg: networkStack.bastionSg,
  description:
    "Bastion EC2 (public subnet, IPv6-only) running cloudflared → Cloudflare Tunnel",
});
bastionStack.addDependency(networkStack);
bastionStack.addDependency(dataAppStack);

Tags.of(app).add("Project", config.projectName);
Tags.of(app).add("Environment", config.environmentName);
Tags.of(app).add("ManagedBy", "cdk");
