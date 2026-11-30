import { ArnFormat, Aws, CfnOutput, Duration, Fn, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import {
  API_REPOSITORY,
  CLUSTER_NAME,
  CODEDEPLOY_APP_NAME,
  EXPORTS,
  GITHUB_ORG,
  GITHUB_ROLES,
  GitHubRoleSpec,
  LEASE_SLOTS,
  LEASE_TABLE_NAME,
  PROJECTS,
  ProjectName,
  ProjectSpec,
  RepoName,
  githubRepoUrl,
  SSM_ALB_DNS,
  SSM_ARTIFACT_BUCKET,
  SSM_PREFIX,
  WEB_REPOSITORY,
  githubSubject,
} from './contracts';
import { ALL_AT_ONCE, BOOTSTRAP_IMAGE_TAG, CANARY_10_PERCENT_5_MINUTES } from '../config/envs';

const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
const STS_AUDIENCE = 'sts.amazonaws.com';
const VPC_CIDR = '10.40.0.0/16';
const PUBLIC_SUBNET_MASK = 24;
const PRIVATE_SUBNET_MASK = 20;
const MAX_AZS = 2;
const NAT_GATEWAYS = 1;
const VERIFIED_TAG_PREFIX = 'verified-';
const VERIFIED_IMAGES_TO_KEEP = 100;
const UNVERIFIED_IMAGE_MAX_AGE = Duration.days(14);
const REPORT_RETENTION = Duration.days(90);
const BUILD_TIMEOUT = Duration.minutes(60);
const GITHUB_ROLE_SESSION = Duration.hours(1);
// Merge-queue and release workflows hold one session across lease waits, deploys and tests
// (they request 5400s), and must still be able to release their leases at the end.
const GITHUB_LONG_ROLE_SESSION = Duration.hours(2);
const CDK_QUALIFIER = 'hnb659fds';
const ARTIFACT_PREFIXES = ['timings/', 'reports/'];

/** Deployment targets a deploy project may touch. Env names are encoded in resource names. */
interface DeployScope {
  readonly envPrefixes: readonly string[];
  readonly deploymentConfigs: readonly string[];
}

const NON_PROD_SCOPE: DeployScope = { envPrefixes: ['staging-', 'eph-pr-'], deploymentConfigs: [ALL_AT_ONCE] };
const PROD_SCOPE: DeployScope = { envPrefixes: ['prod-'], deploymentConfigs: [CANARY_10_PERCENT_5_MINUTES] };

export class SharedStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly alb: elbv2.ApplicationLoadBalancer;
  readonly albSecurityGroup: ec2.SecurityGroup;
  readonly codeBuildSecurityGroup: ec2.SecurityGroup;
  readonly prodSmokeSecurityGroup: ec2.SecurityGroup;
  readonly artifactBucket: s3.Bucket;
  readonly leaseTable: dynamodb.Table;
  readonly projects: Readonly<Record<ProjectName, codebuild.Project>>;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(VPC_CIDR),
      maxAzs: MAX_AZS,
      natGateways: NAT_GATEWAYS,
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: PUBLIC_SUBNET_MASK },
        { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: PRIVATE_SUBNET_MASK },
      ],
      restrictDefaultSecurityGroup: true,
    });
    this.vpc.addFlowLog('FlowLogs', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(
        new logs.LogGroup(this, 'FlowLogGroup', {
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      ),
    });

    new ecs.Cluster(this, 'Cluster', {
      clusterName: CLUSTER_NAME,
      vpc: this.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });

    // Ingress is added by each env stack, one rule per listener port and source.
    this.albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: 'alb',
      description: 'Internal ALB, reachable only from CodeBuild in the VPC and from web tasks',
      allowAllOutbound: false,
    });
    this.codeBuildSecurityGroup = new ec2.SecurityGroup(this, 'CodeBuildSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: 'codebuild-vpc',
      description: 'CodeBuild E2E against staging and ephemeral envs',
      allowAllOutbound: true,
    });
    this.prodSmokeSecurityGroup = new ec2.SecurityGroup(this, 'ProdSmokeSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: 'codebuild-prod-smoke',
      description: 'CodeBuild smoke tests against prod (the only CI source allowed on prod listeners)',
      allowAllOutbound: true,
    });

    this.alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: this.vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroup: this.albSecurityGroup,
      dropInvalidHeaderFields: true,
    });

    const webRepository = this.repository('WebRepository', WEB_REPOSITORY);
    const apiRepository = this.repository('ApiRepository', API_REPOSITORY);
    const repositories = [webRepository, apiRepository];

    this.artifactBucket = new s3.Bucket(this, 'ArtifactBucket', {
      // Name is generated by CloudFormation so the account ID never appears in it; consumers read
      // ARTIFACT_BUCKET or /shop/artifact-bucket.
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ prefix: 'reports/', expiration: REPORT_RETENTION }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.leaseTable = new dynamodb.Table(this, 'LeaseTable', {
      tableName: LEASE_TABLE_NAME,
      partitionKey: { name: 'slot', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.seedLeaseSlots();

    new ssm.StringParameter(this, 'AlbDnsParameter', {
      parameterName: SSM_ALB_DNS,
      stringValue: this.alb.loadBalancerDnsName,
      description: 'DNS name of the internal ALB',
    });
    new ssm.StringParameter(this, 'ArtifactBucketParameter', {
      parameterName: SSM_ARTIFACT_BUCKET,
      stringValue: this.artifactBucket.bucketName,
      description: 'Bucket for build reports and timing records',
    });

    new codedeploy.EcsApplication(this, 'CodeDeployApplication', { applicationName: CODEDEPLOY_APP_NAME });

    const projects = {} as Record<ProjectName, codebuild.Project>;
    for (const spec of PROJECTS) {
      projects[spec.name] = this.project(spec);
    }
    this.projects = projects;

    this.grantMergePush(projects['shop-merge'], repositories);
    this.grantDeploy(projects['shop-deploy'], repositories, NON_PROD_SCOPE);
    this.grantDeploy(projects['shop-promote'], repositories, PROD_SCOPE);
    this.grantAssumeCdkRoles(projects['infra-deploy-env'], `cdk-${CDK_QUALIFIER}-*`);
    this.grantAssumeCdkRoles(projects['infra-deploy-prod'], `cdk-${CDK_QUALIFIER}-*`);

    const provider = new iam.OidcProviderNative(this, 'GitHubOidcProvider', {
      url: `https://${GITHUB_OIDC_HOST}`,
      clientIds: [STS_AUDIENCE],
    });
    for (const spec of GITHUB_ROLES) {
      this.githubRole(provider, spec);
    }

    this.publishExport(EXPORTS.vpcId, this.vpc.vpcId);
    const privateSubnets = this.vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnets;
    this.publishExport(EXPORTS.privateSubnetIds, Fn.join(',', privateSubnets.map((s) => s.subnetId)));
    this.publishExport(
      EXPORTS.privateRouteTableIds,
      Fn.join(',', privateSubnets.map((s) => s.routeTable.routeTableId)),
    );
    this.publishExport(EXPORTS.albArn, this.alb.loadBalancerArn);
    this.publishExport(EXPORTS.albDns, this.alb.loadBalancerDnsName);
    this.publishExport(EXPORTS.albSecurityGroupId, this.albSecurityGroup.securityGroupId);
    this.publishExport(EXPORTS.codeBuildSecurityGroupId, this.codeBuildSecurityGroup.securityGroupId);
    this.publishExport(EXPORTS.prodSmokeSecurityGroupId, this.prodSmokeSecurityGroup.securityGroupId);
    this.publishExport(EXPORTS.artifactBucketName, this.artifactBucket.bucketName);
  }

  /**
   * Creates one row per lease slot. The conditional put never overwrites an existing row, so a
   * stack update cannot clobber a live lease (`holder`, `expiresAt`). Rows are left on delete.
   */
  private seedLeaseSlots(): void {
    for (const { slot, pool } of LEASE_SLOTS) {
      const putItem: cr.AwsSdkCall = {
        service: 'DynamoDB',
        action: 'putItem',
        parameters: {
          TableName: this.leaseTable.tableName,
          Item: { slot: { S: slot }, pool: { S: pool } },
          ConditionExpression: 'attribute_not_exists(slot)',
        },
        physicalResourceId: cr.PhysicalResourceId.of(`lease-slot-${slot}`),
        ignoreErrorCodesMatching: 'ConditionalCheckFailedException',
      };
      new cr.AwsCustomResource(this, `LeaseSlot-${slot}`, {
        onCreate: putItem,
        onUpdate: putItem,
        installLatestAwsSdk: false,
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({ actions: ['dynamodb:PutItem'], resources: [this.leaseTable.tableArn] }),
        ]),
      });
    }
  }

  private publishExport(name: string, value: string): void {
    new CfnOutput(this, name.replace(/[^A-Za-z0-9]/g, ''), { value, exportName: name });
  }

  private repository(id: string, name: string): ecr.Repository {
    return new ecr.Repository(this, id, {
      repositoryName: name,
      imageScanOnPush: true,
      // Images are keyed by git tree SHA; immutability guarantees prod runs exactly what was verified.
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      // ECR applies rules in priority order and an image matched by a higher-priority rule cannot be
      // expired by a lower one, so rules 1 and 2 protect verified and bootstrap images from rule 3.
      lifecycleRules: [
        {
          rulePriority: 1,
          description: 'Keep the newest verified images',
          tagPrefixList: [VERIFIED_TAG_PREFIX],
          maxImageCount: VERIFIED_IMAGES_TO_KEEP,
        },
        {
          rulePriority: 2,
          // Tags are immutable, so there is exactly one bootstrap image and it is never expired.
          description: 'Never expire the bootstrap image',
          tagPatternList: [BOOTSTRAP_IMAGE_TAG],
          maxImageCount: 1,
        },
        {
          rulePriority: 3,
          description: 'Expire all other images',
          tagStatus: ecr.TagStatus.ANY,
          maxImageAge: UNVERIFIED_IMAGE_MAX_AGE,
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  private project(spec: ProjectSpec): codebuild.Project {
    const logGroup = new logs.LogGroup(this, `${spec.name}-logs`, {
      logGroupName: `/aws/codebuild/${spec.name}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const project = new codebuild.Project(this, spec.name, {
      projectName: spec.name,
      source: codebuild.Source.gitHub({
        owner: GITHUB_ORG,
        repo: spec.repo,
        webhook: false,
        reportBuildStatus: false,
      }),
      buildSpec: codebuild.BuildSpec.fromSourceFilename(spec.buildspec),
      environment: {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.MEDIUM,
        privileged: spec.privileged,
      },
      environmentVariables: {
        ARTIFACT_BUCKET: { value: this.artifactBucket.bucketName },
        AWS_REGION: { value: Aws.REGION },
        ...(spec.vpcSecurityGroup ? { ALB_DNS: { value: this.alb.loadBalancerDnsName } } : {}),
      },
      logging: { cloudWatch: { logGroup } },
      timeout: BUILD_TIMEOUT,
      ...(spec.vpcSecurityGroup
        ? {
            vpc: this.vpc,
            subnetSelection: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
            securityGroups: [
              spec.vpcSecurityGroup === 'codebuild-prod-smoke' ? this.prodSmokeSecurityGroup : this.codeBuildSecurityGroup,
            ],
          }
        : {}),
    });
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: ARTIFACT_PREFIXES.map((prefix) => this.artifactBucket.arnForObjects(`${prefix}*`)),
      }),
    );
    project.addToRolePolicy(this.readShopParameters());
    return project;
  }

  private readShopParameters(): iam.PolicyStatement {
    return new iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath'],
      resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: `${SSM_PREFIX.slice(1)}*` })],
    });
  }

  private grantMergePush(project: codebuild.Project, repositories: ecr.Repository[]): void {
    for (const repository of repositories) {
      repository.grantPullPush(project);
    }
    // DescribeImages lets the build skip pushing a tree SHA that already exists (tags are immutable).
    project.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['ecr:DescribeImages'], resources: repositories.map((r) => r.repositoryArn) }),
    );
  }

  private grantDeploy(project: codebuild.Project, repositories: ecr.Repository[], scope: DeployScope): void {
    const services = scope.envPrefixes.map((p) =>
      this.formatArn({ service: 'ecs', resource: 'service', resourceName: `${CLUSTER_NAME}/shop-${p}*` }),
    );
    const deploymentGroups = scope.envPrefixes.map((p) =>
      this.codeDeployArn('deploymentgroup', `${CODEDEPLOY_APP_NAME}/${p}*`),
    );
    const roles = scope.envPrefixes.map((p) => `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/shop-${p}*`);

    project.addToRolePolicy(new iam.PolicyStatement({ actions: ['ecs:DescribeServices'], resources: services }));
    // DescribeTaskDefinition and RegisterTaskDefinition do not support resource-level permissions.
    project.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['ecs:DescribeTaskDefinition', 'ecs:RegisterTaskDefinition'], resources: ['*'] }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['codedeploy:CreateDeployment', 'codedeploy:GetDeployment'],
        resources: deploymentGroups,
      }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['codedeploy:GetDeploymentConfig'],
        resources: scope.deploymentConfigs.map((c) => this.codeDeployArn('deploymentconfig', c)),
      }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['codedeploy:RegisterApplicationRevision', 'codedeploy:GetApplicationRevision'],
        resources: [this.codeDeployArn('application', CODEDEPLOY_APP_NAME)],
      }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: roles,
        conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
      }),
    );
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecr:DescribeImages', 'ecr:BatchGetImage', 'ecr:DescribeRepositories'],
        resources: repositories.map((r) => r.repositoryArn),
      }),
    );
  }

  private codeDeployArn(resourceType: string, name: string): string {
    return `arn:${Aws.PARTITION}:codedeploy:${Aws.REGION}:${Aws.ACCOUNT_ID}:${resourceType}:${name}`;
  }

  private grantAssumeCdkRoles(project: codebuild.Project, rolePattern: string): void {
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [`arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/${rolePattern}`],
      }),
    );
  }

  private githubRole(provider: iam.OidcProviderNative, spec: GitHubRoleSpec): iam.Role {
    const { operator, sub } = githubSubject(spec.repo, spec.trigger);
    const conditions: Record<string, Record<string, string>> = {
      StringEquals: { [`${GITHUB_OIDC_HOST}:aud`]: STS_AUDIENCE },
    };
    conditions[operator] = { ...(conditions[operator] ?? {}), [`${GITHUB_OIDC_HOST}:sub`]: sub };

    const role = new iam.Role(this, spec.name, {
      roleName: spec.name,
      description: `GitHub Actions role for ${spec.repo} (${spec.trigger})`,
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, conditions),
      maxSessionDuration: spec.trigger === 'pull_request' ? GITHUB_ROLE_SESSION : GITHUB_LONG_ROLE_SESSION,
    });

    const projectArn = (name: ProjectName) => this.formatArn({ service: 'codebuild', resource: 'project', resourceName: name });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds'],
        resources: spec.projects.map(projectArn),
      }),
    );
    // Defense in depth: a caller can only run the buildspec committed in the project's own repo.
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ['codebuild:StartBuild'],
        resources: spec.projects.map(projectArn),
        conditions: { Null: { 'codebuild:source.buildspec': 'false' } },
      }),
    );
    const projectsByRepo = new Map<string, ProjectName[]>();
    for (const project of PROJECTS.filter((p) => spec.projects.includes(p.name))) {
      projectsByRepo.set(project.repo, [...(projectsByRepo.get(project.repo) ?? []), project.name]);
    }
    for (const [repo, names] of projectsByRepo) {
      // IfExists makes this fail closed: a StartBuild without a location override is also denied.
      role.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.DENY,
          actions: ['codebuild:StartBuild'],
          resources: names.map(projectArn),
          conditions: { StringNotEqualsIfExists: { 'codebuild:source.location': githubRepoUrl(repo as RepoName) } },
        }),
      );
    }
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:GetLogEvents'],
        resources: spec.projects.map((name) =>
          this.formatArn({
            service: 'logs',
            resource: 'log-group',
            resourceName: `/aws/codebuild/${name}:log-stream:*`,
            arnFormat: ArnFormat.COLON_RESOURCE_NAME,
          }),
        ),
      }),
    );
    if (spec.leases) {
      this.leaseTable.grant(role, 'dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:Query', 'dynamodb:Scan');
    }
    if (spec.ciState) {
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: `${SSM_PREFIX.slice(1)}*` })],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [this.artifactBucket.arnForObjects('timings/*')] }),
      );
    }
    return role;
  }
}
