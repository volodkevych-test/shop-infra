import { Aws, Duration, Fn, RemovalPolicy, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { BOOTSTRAP_IMAGE_TAG, EnvConfig, Ports, ports } from '../config/envs';
import {
  API_CONTAINER_PORT,
  API_HEALTH_PATH,
  API_REPOSITORY,
  CLUSTER_NAME,
  CODEDEPLOY_APP_NAME,
  EXPORTS,
  WEB_CONTAINER_PORT,
  WEB_HEALTH_PATH,
  WEB_REPOSITORY,
} from './contracts';

const TASK_CPU = 256;
const TASK_MEMORY_MIB = 512;
const AZ_COUNT = 2;
const HEALTH_CHECK_INTERVAL = Duration.seconds(15);
const HEALTH_CHECK_GRACE = Duration.seconds(60);
const DEREGISTRATION_DELAY = Duration.seconds(30);
const FIVE_XX_THRESHOLD = 5;
const P99_LATENCY_THRESHOLD_SECONDS = 2;
const ALARM_PERIOD = Duration.minutes(1);
const ALARM_EVALUATION_PERIODS = 2;

export interface EnvStackProps extends StackProps {
  readonly envConfig: EnvConfig;
}

interface ServiceSpec {
  readonly id: 'Web' | 'Api';
  readonly role: 'web' | 'api';
  readonly repository: string;
  readonly containerPort: number;
  readonly healthPath: string;
  readonly prodPort: number;
  readonly testPort: number;
  readonly environment: Record<string, string>;
}

export interface EnvService {
  readonly service: ecs.FargateService;
  readonly securityGroup: ec2.SecurityGroup;
  readonly deploymentGroup: codedeploy.EcsDeploymentGroup;
  readonly alarms: cloudwatch.Alarm[];
}

/** One application environment: web and api Fargate services behind the shared internal ALB. */
export class EnvStack extends Stack {
  readonly envConfig: EnvConfig;
  readonly ports: Ports;
  readonly table: dynamodb.Table;
  readonly web: EnvService;
  readonly api: EnvService;

  private readonly vpc: ec2.IVpc;
  private readonly cluster: ecs.ICluster;
  private readonly alb: elbv2.IApplicationLoadBalancer;
  private readonly albSecurityGroup: ec2.ISecurityGroup;
  private readonly ciSecurityGroup: ec2.ISecurityGroup;
  private readonly application: codedeploy.IEcsApplication;

  constructor(scope: Construct, id: string, props: EnvStackProps) {
    super(scope, id, props);
    const env = props.envConfig;
    this.envConfig = env;
    this.ports = ports(env.slot);
    Tags.of(this).add('shop:env', env.name);

    this.vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
      vpcId: Fn.importValue(EXPORTS.vpcId),
      availabilityZones: Array.from({ length: AZ_COUNT }, (_, i) => Fn.select(i, Fn.getAzs())),
      privateSubnetIds: Fn.split(',', Fn.importValue(EXPORTS.privateSubnetIds), AZ_COUNT),
      privateSubnetRouteTableIds: Fn.split(',', Fn.importValue(EXPORTS.privateRouteTableIds), AZ_COUNT),
    });
    this.cluster = ecs.Cluster.fromClusterAttributes(this, 'Cluster', {
      clusterName: CLUSTER_NAME,
      vpc: this.vpc,
    });
    this.albSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'AlbSecurityGroup',
      Fn.importValue(EXPORTS.albSecurityGroupId),
      { allowAllOutbound: false },
    );
    this.alb = elbv2.ApplicationLoadBalancer.fromApplicationLoadBalancerAttributes(this, 'Alb', {
      loadBalancerArn: Fn.importValue(EXPORTS.albArn),
      loadBalancerDnsName: Fn.importValue(EXPORTS.albDns),
      securityGroupId: Fn.importValue(EXPORTS.albSecurityGroupId),
      securityGroupAllowsAllOutbound: false,
      vpc: this.vpc,
    });
    // Prod listeners are reachable only from the prod smoke project; E2E reaches non-prod only.
    this.ciSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'CiSecurityGroup',
      Fn.importValue(env.kind === 'prod' ? EXPORTS.prodSmokeSecurityGroupId : EXPORTS.codeBuildSecurityGroupId),
    );
    this.application = codedeploy.EcsApplication.fromEcsApplicationName(this, 'Application', CODEDEPLOY_APP_NAME);

    this.table = new dynamodb.Table(this, 'Table', {
      tableName: `shop-${env.name}`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: env.kind === 'prod' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    this.api = this.service({
      id: 'Api',
      role: 'api',
      repository: API_REPOSITORY,
      containerPort: API_CONTAINER_PORT,
      healthPath: API_HEALTH_PATH,
      prodPort: this.ports.apiProd,
      testPort: this.ports.apiTest,
      environment: {
        PORT: String(API_CONTAINER_PORT),
        TABLE_NAME: this.table.tableName,
        SEED_ON_START: 'true',
        AWS_REGION: Aws.REGION,
      },
    });
    this.table.grantReadWriteData(this.api.service.taskDefinition.taskRole);

    this.web = this.service({
      id: 'Web',
      role: 'web',
      repository: WEB_REPOSITORY,
      containerPort: WEB_CONTAINER_PORT,
      healthPath: WEB_HEALTH_PATH,
      prodPort: this.ports.webProd,
      testPort: this.ports.webTest,
      environment: {
        PORT: String(WEB_CONTAINER_PORT),
        // Next.js standalone binds to HOSTNAME; the ALB health check needs it on all interfaces.
        HOSTNAME: '0.0.0.0',
        API_URL: `http://${this.alb.loadBalancerDnsName}:${this.ports.apiProd}`,
      },
    });

    // Server-side rendering in web calls the api through the ALB prod listener.
    this.albSecurityGroup.addIngressRule(
      this.web.securityGroup,
      ec2.Port.tcp(this.ports.apiProd),
      `${env.name} web tasks to api prod listener`,
    );
    // The env's four listener ports are contiguous; one range rule keeps the ALB security group
    // well under its per-group rule quota when all ephemeral slots are in use.
    this.albSecurityGroup.addIngressRule(
      this.ciSecurityGroup,
      ec2.Port.tcpRange(this.ports.webProd, this.ports.apiTest),
      `${env.name} CodeBuild in VPC to listeners`,
    );
  }

  private service(spec: ServiceSpec): EnvService {
    const env = this.envConfig;
    const prefix = `shop-${env.name}-${spec.role}`;

    const logGroup = new logs.LogGroup(this, `${spec.id}LogGroup`, {
      logGroupName: `/shop/${env.name}/${spec.role}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Fixed role names let the deploy projects scope iam:PassRole to shop-<env>-*.
    const executionRole = new iam.Role(this, `${spec.id}ExecutionRole`, {
      roleName: `${prefix}-exec`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    const taskRole = new iam.Role(this, `${spec.id}TaskRole`, {
      roleName: `${prefix}-task`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, `${spec.id}TaskDefinition`, {
      family: prefix,
      cpu: TASK_CPU,
      memoryLimitMiB: TASK_MEMORY_MIB,
      executionRole,
      taskRole,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    taskDefinition.addContainer(spec.role, {
      containerName: spec.role,
      image: ecs.ContainerImage.fromEcrRepository(
        ecr.Repository.fromRepositoryName(this, `${spec.id}Repository`, spec.repository),
        BOOTSTRAP_IMAGE_TAG,
      ),
      portMappings: [{ containerPort: spec.containerPort, protocol: ecs.Protocol.TCP }],
      environment: spec.environment,
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: spec.role }),
      readonlyRootFilesystem: false,
    });

    const securityGroup = new ec2.SecurityGroup(this, `${spec.id}SecurityGroup`, {
      vpc: this.vpc,
      description: `${prefix} tasks, reachable only from the ALB`,
      allowAllOutbound: true,
    });

    const service = new ecs.FargateService(this, `${spec.id}Service`, {
      serviceName: prefix,
      cluster: this.cluster,
      taskDefinition,
      desiredCount: env.desiredCount,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [securityGroup],
      deploymentController: { type: ecs.DeploymentControllerType.CODE_DEPLOY },
      healthCheckGracePeriod: HEALTH_CHECK_GRACE,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
    });

    const blue = this.targetGroup(`${spec.id}Blue`, spec);
    const green = this.targetGroup(`${spec.id}Green`, spec);
    const prodListener = this.listener(`${spec.id}ProdListener`, spec.prodPort, blue);
    const testListener = this.listener(`${spec.id}TestListener`, spec.testPort, green);
    // Registers ALB -> task ingress/egress on the container port. Green targets use the same
    // security group and port, so no separate rule is needed (a duplicate would fail to create).
    service.attachToApplicationTargetGroup(blue);

    const alarms = [blue, green].flatMap((tg, i) => this.alarms(`${spec.id}${i === 0 ? 'Blue' : 'Green'}`, tg));
    const isProd = env.kind === 'prod';
    const deploymentGroup = new codedeploy.EcsDeploymentGroup(this, `${spec.id}DeploymentGroup`, {
      application: this.application,
      deploymentGroupName: `${env.name}-${spec.role}`,
      service,
      blueGreenDeploymentConfig: { blueTargetGroup: blue, greenTargetGroup: green, listener: prodListener, testListener },
      deploymentConfig: codedeploy.EcsDeploymentConfig.fromEcsDeploymentConfigName(
        this,
        `${spec.id}DeploymentConfig`,
        env.deploymentConfig,
      ),
      alarms: isProd ? alarms : [],
      autoRollback: { failedDeployment: true, stoppedDeployment: true, deploymentInAlarm: isProd },
    });

    return { service, securityGroup, deploymentGroup, alarms };
  }

  private targetGroup(id: string, spec: ServiceSpec): elbv2.ApplicationTargetGroup {
    return new elbv2.ApplicationTargetGroup(this, id, {
      vpc: this.vpc,
      port: spec.containerPort,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      deregistrationDelay: DEREGISTRATION_DELAY,
      healthCheck: {
        path: spec.healthPath,
        healthyHttpCodes: '200',
        interval: HEALTH_CHECK_INTERVAL,
      },
    });
  }

  private listener(id: string, port: number, targetGroup: elbv2.ApplicationTargetGroup): elbv2.ApplicationListener {
    return new elbv2.ApplicationListener(this, id, {
      loadBalancer: this.alb,
      port,
      protocol: elbv2.ApplicationProtocol.HTTP,
      // Ingress is granted explicitly per source security group; never open to any address.
      open: false,
      defaultTargetGroups: [targetGroup],
    });
  }

  private alarms(id: string, targetGroup: elbv2.ApplicationTargetGroup): cloudwatch.Alarm[] {
    const fiveXx = new cloudwatch.Alarm(this, `${id}5xxAlarm`, {
      metric: targetGroup.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
        period: ALARM_PERIOD,
        statistic: cloudwatch.Stats.SUM,
      }),
      threshold: FIVE_XX_THRESHOLD,
      evaluationPeriods: ALARM_EVALUATION_PERIODS,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const latency = new cloudwatch.Alarm(this, `${id}P99Alarm`, {
      metric: targetGroup.metrics.targetResponseTime({ period: ALARM_PERIOD, statistic: cloudwatch.Stats.p(99) }),
      threshold: P99_LATENCY_THRESHOLD_SECONDS,
      evaluationPeriods: ALARM_EVALUATION_PERIODS,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    return [fiveXx, latency];
  }
}
