import { Match, Template } from 'aws-cdk-lib/assertions';
import { STATIC_ENVS } from '../config/envs';
import { OPEN_IPV4, OPEN_IPV6, envTemplate, propsOf } from './helpers';

const importOf = (name: string) => ({ 'Fn::ImportValue': name });

describe.each(STATIC_ENVS.map((e) => [e.name, e] as const))('env %s', (name, env) => {
  const template: Template = envTemplate(name);

  test('two Fargate services in private subnets without public IPs, controlled by CodeDeploy', () => {
    const services = propsOf(template, 'AWS::ECS::Service');
    expect(services.map((s) => s.ServiceName).sort()).toEqual([`shop-${name}-api`, `shop-${name}-web`]);
    for (const service of services) {
      expect(service.LaunchType).toBe('FARGATE');
      expect(service.DeploymentController).toEqual({ Type: 'CODE_DEPLOY' });
      expect(service.DesiredCount).toBe(env.desiredCount);
      expect(service.Cluster).toBe('shop');
      const network = service.NetworkConfiguration.AwsvpcConfiguration;
      expect(network.AssignPublicIp).toBe('DISABLED');
      expect(JSON.stringify(network.Subnets)).toContain('shop-shared:PrivateSubnetIds');
    }
  });

  test('task definitions use contract families, containers, ports and env vars', () => {
    const defs = propsOf(template, 'AWS::ECS::TaskDefinition');
    const web = defs.find((d) => d.Family === `shop-${name}-web`)!;
    const api = defs.find((d) => d.Family === `shop-${name}-api`)!;
    expect(web.ContainerDefinitions).toHaveLength(1);
    expect(api.ContainerDefinitions).toHaveLength(1);
    const [webContainer] = web.ContainerDefinitions;
    const [apiContainer] = api.ContainerDefinitions;
    expect(webContainer.Name).toBe('web');
    expect(webContainer.PortMappings).toEqual([{ ContainerPort: 3000, Protocol: 'tcp' }]);
    expect(apiContainer.Name).toBe('api');
    expect(apiContainer.PortMappings).toEqual([{ ContainerPort: 8080, Protocol: 'tcp' }]);

    const envOf = (c: any) => Object.fromEntries(c.Environment.map((e: any) => [e.Name, e.Value]));
    const apiEnv = envOf(apiContainer);
    expect(apiEnv.PORT).toBe('8080');
    expect(apiEnv.SEED_ON_START).toBe('true');
    expect(apiEnv.AWS_REGION).toEqual({ Ref: 'AWS::Region' });
    expect(apiEnv.TABLE_NAME).toBeDefined();
    const webEnv = envOf(webContainer);
    expect(webEnv.PORT).toBe('3000');
    expect(webEnv.API_URL).toEqual({
      'Fn::Join': ['', ['http://', importOf('shop-shared:AlbDns'), `:${10000 + 10 * env.slot + 2}`]],
    });
  });

  test('images come from the shared ECR repositories at the bootstrap tag', () => {
    const images = propsOf(template, 'AWS::ECS::TaskDefinition').map((d) => JSON.stringify(d.ContainerDefinitions[0].Image));
    expect(images.some((i) => i.includes('/shop/web:bootstrap'))).toBe(true);
    expect(images.some((i) => i.includes('/shop/api:bootstrap'))).toBe(true);
  });

  test('blue and green IP target groups per service with contract health checks', () => {
    const groups = propsOf(template, 'AWS::ElasticLoadBalancingV2::TargetGroup');
    expect(groups).toHaveLength(4);
    for (const g of groups) expect(g.TargetType).toBe('ip');
    expect(groups.filter((g) => g.HealthCheckPath === '/api/health' && g.Port === 3000)).toHaveLength(2);
    expect(groups.filter((g) => g.HealthCheckPath === '/health' && g.Port === 8080)).toHaveLength(2);
  });

  test('four HTTP listeners on the contract ports of the shared ALB', () => {
    const base = 10000 + 10 * env.slot;
    const listeners = propsOf(template, 'AWS::ElasticLoadBalancingV2::Listener');
    expect(listeners.map((l) => l.Port).sort()).toEqual([base, base + 1, base + 2, base + 3]);
    for (const l of listeners) {
      expect(l.Protocol).toBe('HTTP');
      expect(l.LoadBalancerArn).toEqual(importOf('shop-shared:AlbArn'));
    }
  });

  test('deployment groups use the contract names, configs and rollback settings', () => {
    const isProd = env.kind === 'prod';
    for (const role of ['web', 'api']) {
      template.hasResourceProperties('AWS::CodeDeploy::DeploymentGroup', {
        ApplicationName: 'shop',
        DeploymentGroupName: `${name}-${role}`,
        DeploymentConfigName: env.deploymentConfig,
        DeploymentStyle: { DeploymentOption: 'WITH_TRAFFIC_CONTROL', DeploymentType: 'BLUE_GREEN' },
        AutoRollbackConfiguration: {
          Enabled: true,
          Events: isProd
            ? Match.arrayWith(['DEPLOYMENT_FAILURE', 'DEPLOYMENT_STOP_ON_REQUEST', 'DEPLOYMENT_STOP_ON_ALARM'])
            : Match.not(Match.arrayWith(['DEPLOYMENT_STOP_ON_ALARM'])),
        },
        AlarmConfiguration: isProd ? Match.objectLike({ Enabled: true }) : Match.absent(),
      });
    }
  });

  test('5xx and p99 alarms per target group', () => {
    const alarms = propsOf(template, 'AWS::CloudWatch::Alarm');
    expect(alarms.filter((a) => a.MetricName === 'HTTPCode_Target_5XX_Count')).toHaveLength(4);
    expect(alarms.filter((a) => a.MetricName === 'TargetResponseTime' && a.ExtendedStatistic === 'p99')).toHaveLength(4);
  });

  test('app table with pk/sk on demand', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      Properties: {
        TableName: `shop-${name}`,
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
      },
      DeletionPolicy: env.kind === 'prod' ? 'Retain' : 'Delete',
    });
  });

  test('api task role can only use its own table', () => {
    const [tableId] = Object.keys(template.findResources('AWS::DynamoDB::Table'));
    const dynamoStatements = propsOf(template, 'AWS::IAM::Policy')
      .flatMap((p) => p.PolicyDocument.Statement)
      .filter((s) => [s.Action].flat().some((a: string) => a.startsWith('dynamodb:')));
    expect(dynamoStatements.length).toBeGreaterThan(0);
    for (const s of dynamoStatements) {
      for (const r of [s.Resource].flat()) {
        expect(JSON.stringify(r)).toContain(tableId);
      }
    }
  });

  test('no ingress from anywhere', () => {
    for (const sg of propsOf(template, 'AWS::EC2::SecurityGroup')) {
      for (const rule of sg.SecurityGroupIngress ?? []) {
        expect(rule.CidrIp).not.toBe(OPEN_IPV4);
        expect(rule.CidrIpv6).not.toBe(OPEN_IPV6);
      }
    }
    for (const rule of propsOf(template, 'AWS::EC2::SecurityGroupIngress')) {
      expect(rule.CidrIp).toBeUndefined();
      expect(rule.CidrIpv6).toBeUndefined();
      expect(rule.SourceSecurityGroupId).toBeDefined();
    }
  });

  test('ALB ingress only on this env listener ports, from its CI security group and the web tasks', () => {
    // Only the prod smoke security group may reach the prod listeners; codebuild-vpc only non-prod.
    const ciSecurityGroupExport =
      env.kind === 'prod' ? 'shop-shared:ProdSmokeSecurityGroupId' : 'shop-shared:CodeBuildSecurityGroupId';
    const otherExport =
      env.kind === 'prod' ? 'shop-shared:CodeBuildSecurityGroupId' : 'shop-shared:ProdSmokeSecurityGroupId';
    expect(JSON.stringify(template.toJSON())).not.toContain(otherExport);
    const base = 10000 + 10 * env.slot;
    const webSgId = Object.entries(template.findResources('AWS::EC2::SecurityGroup')).find(([, r]: [string, any]) =>
      r.Properties.GroupDescription.startsWith(`shop-${name}-web`),
    )![0];
    const albRules = propsOf(template, 'AWS::EC2::SecurityGroupIngress').filter(
      (r) => JSON.stringify(r.GroupId) === JSON.stringify(importOf('shop-shared:AlbSecurityGroupId')),
    );
    const summary = albRules
      .map((r) => {
        const source =
          JSON.stringify(r.SourceSecurityGroupId) === JSON.stringify(importOf(ciSecurityGroupExport))
            ? 'codebuild'
            : JSON.stringify(r.SourceSecurityGroupId).includes(webSgId)
              ? 'web'
              : 'other';
        return `${source}:${r.FromPort}-${r.ToPort}`;
      })
      .sort();
    expect(summary).toEqual([`codebuild:${base}-${base + 3}`, `web:${base + 2}-${base + 2}`]);
  });

  test('task security groups accept only the ALB on the container port', () => {
    const taskSgIds = Object.keys(template.findResources('AWS::EC2::SecurityGroup'));
    const taskRules = propsOf(template, 'AWS::EC2::SecurityGroupIngress').filter((r) =>
      taskSgIds.some((id) => JSON.stringify(r.GroupId).includes(id)),
    );
    expect(taskRules).toHaveLength(2);
    const keys = taskRules.map((r) => JSON.stringify([r.GroupId, r.FromPort, r.SourceSecurityGroupId]));
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of taskRules) {
      expect(r.SourceSecurityGroupId).toEqual(importOf('shop-shared:AlbSecurityGroupId'));
      expect([3000, 8080]).toContain(r.FromPort);
      expect(r.ToPort).toBe(r.FromPort);
    }
  });

  test('log groups keep one week', () => {
    for (const lg of propsOf(template, 'AWS::Logs::LogGroup')) {
      expect(lg.RetentionInDays).toBe(7);
    }
  });

  test('task and execution role names allow PassRole scoping by env', () => {
    const names = propsOf(template, 'AWS::IAM::Role')
      .map((r) => r.RoleName)
      .filter(Boolean)
      .sort();
    expect(names).toEqual([`shop-${name}-api-exec`, `shop-${name}-api-task`, `shop-${name}-web-exec`, `shop-${name}-web-task`]);
  });
});

test('staging-2 listeners use ports 10020-10023', () => {
  const ports = propsOf(envTemplate('staging-2'), 'AWS::ElasticLoadBalancingV2::Listener')
    .map((l) => l.Port)
    .sort();
  expect(ports).toEqual([10020, 10021, 10022, 10023]);
});
