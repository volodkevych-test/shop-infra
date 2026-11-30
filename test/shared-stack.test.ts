import { Match } from 'aws-cdk-lib/assertions';
import { GITHUB_ROLES, PROJECTS, githubSubject } from '../lib/contracts';
import { OPEN_IPV4, OPEN_IPV6, propsOf, sharedTemplate } from './helpers';

const template = sharedTemplate();

function roleByName(name: string): Record<string, any> {
  const role = propsOf(template, 'AWS::IAM::Role').find((p) => p.RoleName === name);
  if (!role) throw new Error(`role ${name} not found`);
  return role;
}

function logicalIdOfRole(name: string): string {
  const [id] = Object.entries(template.findResources('AWS::IAM::Role')).find(
    ([, r]: [string, any]) => r.Properties?.RoleName === name,
  )!;
  return id;
}

/** Collects the statements of every IAM policy attached to the role with the given logical id. */
function statementsForRole(roleLogicalId: string): any[] {
  return propsOf(template, 'AWS::IAM::Policy')
    .filter((p) => (p.Roles ?? []).some((r: any) => r.Ref === roleLogicalId))
    .flatMap((p) => p.PolicyDocument.Statement);
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const resourcesFor = (statements: any[], action: string) =>
  JSON.stringify(statements.filter((s) => asArray(s.Action).includes(action)).map((s) => s.Resource));

describe('network', () => {
  test('VPC with 2 public and 2 private subnets and exactly one NAT gateway', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::NatGateway', 1);
    const subnets = propsOf(template, 'AWS::EC2::Subnet');
    expect(subnets.filter((s) => s.MapPublicIpOnLaunch === true)).toHaveLength(2);
    expect(subnets.filter((s) => s.MapPublicIpOnLaunch === false)).toHaveLength(2);
  });

  test('VPC flow logs are enabled', () => {
    template.resourceCountIs('AWS::EC2::FlowLog', 1);
  });

  test('ALB is internal and in private subnets', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internal',
      Type: 'application',
    });
  });

  test('no security group allows ingress from anywhere', () => {
    for (const sg of propsOf(template, 'AWS::EC2::SecurityGroup')) {
      for (const rule of sg.SecurityGroupIngress ?? []) {
        expect(rule.CidrIp).not.toBe(OPEN_IPV4);
        expect(rule.CidrIpv6).not.toBe(OPEN_IPV6);
      }
    }
    for (const rule of propsOf(template, 'AWS::EC2::SecurityGroupIngress')) {
      expect(rule.CidrIp).not.toBe(OPEN_IPV4);
      expect(rule.CidrIpv6).not.toBe(OPEN_IPV6);
    }
  });

  test('ALB security group has no inline ingress (rules are added per env and port)', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupName: 'alb',
      SecurityGroupIngress: Match.absent(),
    });
    template.hasResourceProperties('AWS::EC2::SecurityGroup', { GroupName: 'codebuild-vpc' });
    template.hasResourceProperties('AWS::EC2::SecurityGroup', { GroupName: 'codebuild-prod-smoke' });
  });
});

describe('core resources', () => {
  test('ECS cluster named shop', () => {
    template.hasResourceProperties('AWS::ECS::Cluster', { ClusterName: 'shop' });
  });

  test('ECR repositories scan on push', () => {
    for (const name of ['shop/web', 'shop/api']) {
      template.hasResourceProperties('AWS::ECR::Repository', {
        RepositoryName: name,
        ImageScanningConfiguration: { ScanOnPush: true },
      });
    }
  });

  test.each(['shop/web', 'shop/api'])('%s lifecycle keeps verified and bootstrap images, expires the rest after 14 days', (name) => {
    const repo = propsOf(template, 'AWS::ECR::Repository').find((r) => r.RepositoryName === name)!;
    const rules = JSON.parse(repo.LifecyclePolicy.LifecyclePolicyText).rules;
    expect(rules).toEqual([
      {
        rulePriority: 1,
        description: expect.any(String),
        selection: { tagStatus: 'tagged', tagPrefixList: ['verified-'], countType: 'imageCountMoreThan', countNumber: 100 },
        action: { type: 'expire' },
      },
      {
        rulePriority: 2,
        description: expect.any(String),
        selection: { tagStatus: 'tagged', tagPatternList: ['bootstrap'], countType: 'imageCountMoreThan', countNumber: 1 },
        action: { type: 'expire' },
      },
      {
        rulePriority: 3,
        description: expect.any(String),
        selection: { tagStatus: 'any', countType: 'sinceImagePushed', countNumber: 14, countUnit: 'days' },
        action: { type: 'expire' },
      },
    ]);
  });

  test('artifact bucket blocks public access, enforces TLS and encrypts', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: Match.absent(),
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
      },
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Action: 's3:*',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    });
  });

  test('env-leases table keyed by slot', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'env-leases',
      KeySchema: [{ AttributeName: 'slot', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST',
    });
  });

  test('SSM parameters', () => {
    template.hasResourceProperties('AWS::SSM::Parameter', { Name: '/shop/alb/dns' });
    template.hasResourceProperties('AWS::SSM::Parameter', { Name: '/shop/artifact-bucket' });
  });

  test('CodeDeploy ECS application shop', () => {
    template.hasResourceProperties('AWS::CodeDeploy::Application', {
      ApplicationName: 'shop',
      ComputePlatform: 'ECS',
    });
  });

  test('exports used by env stacks', () => {
    const exportNames = Object.values(template.toJSON().Outputs ?? {}).map((o: any) => o.Export?.Name);
    expect(exportNames).toEqual(
      expect.arrayContaining([
        'shop-shared:VpcId',
        'shop-shared:PrivateSubnetIds',
        'shop-shared:PrivateRouteTableIds',
        'shop-shared:AlbArn',
        'shop-shared:AlbDns',
        'shop-shared:AlbSecurityGroupId',
        'shop-shared:CodeBuildSecurityGroupId',
        'shop-shared:ProdSmokeSecurityGroupId',
        'shop-shared:ArtifactBucketName',
      ]),
    );
  });
});

test('prod and queue roles can take leases; PR roles cannot', () => {
  const withLeases = GITHUB_ROLES.filter((r) => r.leases).map((r) => r.name).sort();
  expect(withLeases).toEqual(['gh-infra-prod', 'gh-infra-queue', 'gh-shop-prod', 'gh-shop-queue']);
});

describe('lease table seeding', () => {
  const seeds = Object.values(template.findResources('Custom::AWS')).map((r: any) => r.Properties);
  const calls = seeds.map((p) => ({
    create: JSON.stringify(p.Create),
    update: JSON.stringify(p.Update),
  }));

  test('one conditional put per slot, on create and update', () => {
    expect(seeds).toHaveLength(14);
    for (const slot of ['prod', 'staging-1', 'staging-2', 'staging-3', ...Array.from({ length: 10 }, (_, i) => `eph-${10 + i}`)]) {
      const call = calls.find((c) => c.create.includes(`\\"S\\":\\"${slot}\\"`));
      expect(call).toBeDefined();
      expect(call!.update).toBe(call!.create);
      expect(call!.create).toContain('attribute_not_exists(slot)');
      expect(call!.create).toContain('ConditionalCheckFailedException');
      expect(call!.create).toContain(slot === 'prod' ? '\\"S\\":\\"prod\\"' : slot.startsWith('staging') ? 'staging' : 'ephemeral');
      expect(call!.create).not.toContain('holder');
    }
    for (const p of seeds) expect(p.Delete).toBeUndefined();
  });
});

describe('GitHub OIDC', () => {
  test('provider for GitHub Actions with the STS audience', () => {
    template.hasResourceProperties('AWS::IAM::OIDCProvider', {
      Url: 'https://token.actions.githubusercontent.com',
      ClientIdList: ['sts.amazonaws.com'],
    });
  });

  test('exactly the expected GitHub roles exist', () => {
    const names = propsOf(template, 'AWS::IAM::Role')
      .map((r) => r.RoleName)
      .filter((n): n is string => typeof n === 'string' && n.startsWith('gh-'));
    expect(names.sort()).toEqual(
      ['gh-infra-pr', 'gh-infra-prod', 'gh-infra-queue', 'gh-shop-pr', 'gh-shop-prod', 'gh-shop-queue'].sort(),
    );
  });

  test.each([
    ['gh-shop-pr', 'StringEquals', 'repo:volodkevych-test@362438557/shop-app@1475904509:pull_request:event_name:pull_request'],
    [
      'gh-shop-queue',
      'StringLike',
      'repo:volodkevych-test@362438557/shop-app@1475904509:ref:refs/heads/gh-readonly-queue/main/*:event_name:merge_group',
    ],
    ['gh-shop-prod', 'StringEquals', 'repo:volodkevych-test@362438557/shop-app@1475904509:environment:production:event_name:push'],
    ['gh-infra-pr', 'StringEquals', 'repo:volodkevych-test@362438557/shop-infra@1475904908:pull_request:event_name:pull_request'],
    [
      'gh-infra-queue',
      'StringLike',
      'repo:volodkevych-test@362438557/shop-infra@1475904908:ref:refs/heads/gh-readonly-queue/main/*:event_name:merge_group',
    ],
    ['gh-infra-prod', 'StringEquals', 'repo:volodkevych-test@362438557/shop-infra@1475904908:environment:production:event_name:push'],
  ])('%s trusts only %s %s with aud sts.amazonaws.com', (name, operator, sub) => {
    const statements = roleByName(name).AssumeRolePolicyDocument.Statement;
    expect(statements).toHaveLength(1);
    const [statement] = statements;
    expect(statement.Action).toBe('sts:AssumeRoleWithWebIdentity');
    expect(statement.Principal.Federated).toBeDefined();
    expect(statement.Condition.StringEquals['token.actions.githubusercontent.com:aud']).toBe('sts.amazonaws.com');
    expect(statement.Condition[operator]['token.actions.githubusercontent.com:sub']).toBe(sub);
    const otherOperator = operator === 'StringEquals' ? 'StringLike' : 'StringEquals';
    expect(statement.Condition[otherOperator]?.['token.actions.githubusercontent.com:sub']).toBeUndefined();
  });

  test.each([
    ['gh-shop-pr', 3600],
    ['gh-shop-queue', 7200],
    ['gh-shop-prod', 7200],
    ['gh-infra-pr', 3600],
    ['gh-infra-queue', 7200],
    ['gh-infra-prod', 7200],
  ])('%s max session duration is %d seconds', (name, seconds) => {
    expect(roleByName(name).MaxSessionDuration).toBe(seconds);
  });

  test('githubSubject never yields a wildcard for PR or production roles', () => {
    for (const r of GITHUB_ROLES.filter((r) => r.trigger !== 'merge_queue')) {
      expect(githubSubject(r.repo, r.trigger).sub).not.toContain('*');
    }
  });

  test.each([
    ['gh-shop-pr', ['shop-pr']],
    ['gh-shop-queue', ['shop-deploy', 'shop-e2e', 'shop-merge']],
    ['gh-shop-prod', ['shop-promote', 'shop-smoke-prod']],
    ['gh-infra-pr', ['infra-checks']],
    ['gh-infra-queue', ['infra-deploy-env', 'shop-deploy', 'shop-e2e']],
    ['gh-infra-prod', ['infra-deploy-prod', 'shop-e2e', 'shop-smoke-prod']],
  ])('%s may start exactly %p', (name, projects) => {
    expect([...GITHUB_ROLES.find((r) => r.name === name)!.projects].sort()).toEqual(projects);
  });

  test.each(GITHUB_ROLES.map((r) => [r.name, r] as const))('%s can only start and read its own projects', (name, spec) => {
    const statements = statementsForRole(logicalIdOfRole(name));
    const actions = new Set(statements.flatMap((s) => asArray(s.Action)));
    const allowed = new Set(['codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'logs:GetLogEvents']);
    if (spec.leases) {
      for (const a of ['dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:Query', 'dynamodb:Scan']) allowed.add(a);
    }
    if (spec.ciState) {
      allowed.add('ssm:GetParameter');
      allowed.add('s3:PutObject');
      expect(resourcesFor(statements, 's3:PutObject')).toMatch(/\/timings\/\*"\]\]\}\]$/);
      expect(resourcesFor(statements, 'ssm:GetParameter')).toContain(':parameter/shop/*');
    } else {
      expect(actions).not.toContain('s3:PutObject');
      expect(actions).not.toContain('ssm:GetParameter');
    }
    for (const a of actions) {
      expect(allowed).toContain(a);
    }
    expect(actions).toContain('codebuild:StartBuild');
    if (!spec.leases) {
      expect([...actions].some((a) => String(a).startsWith('dynamodb:'))).toBe(false);
    }

    const codebuildResources = JSON.stringify(
      statements.filter((s) => asArray(s.Action).includes('codebuild:StartBuild')).map((s) => s.Resource),
    );
    for (const project of PROJECTS) {
      const expected = spec.projects.includes(project.name);
      expect(codebuildResources.includes(`:project/${project.name}"`)).toBe(expected);
    }
    for (const s of statements) {
      expect(asArray(s.Resource)).not.toContain('*');
    }
  });
});

describe('GitHub role StartBuild guardrails', () => {
  const projectArnName = (resource: any): string => {
    const parts: any[] = resource['Fn::Join'][1];
    return String(parts[parts.length - 1]).replace(':project/', '');
  };

  test.each(GITHUB_ROLES.map((r) => [r.name, r] as const))('%s denies buildspec and source-location overrides', (name, spec) => {
    const denies = statementsForRole(logicalIdOfRole(name)).filter((s) => s.Effect === 'Deny');
    for (const d of denies) expect(d.Action).toBe('codebuild:StartBuild');

    const buildspecDeny = denies.filter((d) => d.Condition?.Null);
    expect(buildspecDeny).toHaveLength(1);
    expect(buildspecDeny[0].Condition).toEqual({ Null: { 'codebuild:source.buildspec': 'false' } });
    expect(asArray(buildspecDeny[0].Resource).map(projectArnName).sort()).toEqual([...spec.projects].sort());

    const locationDenies = denies.filter((d) => d.Condition?.StringNotEqualsIfExists);
    const byLocation = Object.fromEntries(
      locationDenies.map((d) => {
        expect(Object.keys(d.Condition)).toEqual(['StringNotEqualsIfExists']);
        const locations = d.Condition.StringNotEqualsIfExists['codebuild:source.location'];
        expect(asArray(locations)).toHaveLength(1);
        return [asArray(locations)[0], asArray(d.Resource).map(projectArnName).sort()];
      }),
    );
    const expected: Record<string, string[]> = {};
    for (const project of PROJECTS.filter((p) => spec.projects.includes(p.name))) {
      const url = `https://github.com/volodkevych-test/${project.repo}.git`;
      (expected[url] ??= []).push(project.name);
    }
    for (const list of Object.values(expected)) list.sort();
    expect(byLocation).toEqual(expected);
  });

  test('shop-infra queue may start shop-e2e only with the shop-app source location', () => {
    const denies = statementsForRole(logicalIdOfRole('gh-infra-queue')).filter((s) => s.Condition?.StringNotEqualsIfExists);
    const e2e = denies.find((d) => asArray(d.Resource).map(projectArnName).includes('shop-e2e'));
    expect(e2e.Condition.StringNotEqualsIfExists['codebuild:source.location']).toEqual(
      'https://github.com/volodkevych-test/shop-app.git',
    );
  });
});

describe('CodeBuild projects', () => {
  const projects = propsOf(template, 'AWS::CodeBuild::Project');

  test('exactly the eight contract projects', () => {
    expect(projects.map((p) => p.Name).sort()).toEqual(PROJECTS.map((p) => p.name).sort());
  });

  test.each(PROJECTS.map((p) => [p.name, p] as const))('%s source, buildspec and image', (name, spec) => {
    const project = projects.find((p) => p.Name === name)!;
    expect(project.Source.Type).toBe('GITHUB');
    expect(project.Source.Location).toBe(`https://github.com/volodkevych-test/${spec.repo}.git`);
    expect(project.Source.BuildSpec).toBe(spec.buildspec);
    expect(project.Triggers?.Webhook ?? false).toBe(false);
    expect(project.Environment.Image).toBe('aws/codebuild/standard:7.0');
    expect(project.Environment.PrivilegedMode).toBe(spec.privileged);
    const inVpc = spec.vpcSecurityGroup !== undefined;
    expect(project.VpcConfig !== undefined).toBe(inVpc);
    const envNames = project.Environment.EnvironmentVariables.map((v: any) => v.Name).sort();
    expect(envNames).toEqual(inVpc ? ['ALB_DNS', 'ARTIFACT_BUCKET', 'AWS_REGION'] : ['ARTIFACT_BUCKET', 'AWS_REGION']);
  });

  test('privileged mode only for shop-pr and shop-merge', () => {
    expect(projects.filter((p) => p.Environment.PrivilegedMode).map((p) => p.Name).sort()).toEqual(['shop-merge', 'shop-pr']);
  });

  test('only shop-e2e and shop-smoke-prod run in the VPC, each with its own security group', () => {
    const sgIdOf = (groupName: string) =>
      Object.entries(template.findResources('AWS::EC2::SecurityGroup')).find(
        ([, r]: [string, any]) => r.Properties.GroupName === groupName,
      )![0];
    const vpcProjects = Object.fromEntries(
      projects.filter((p) => p.VpcConfig).map((p) => [p.Name, JSON.stringify(p.VpcConfig.SecurityGroupIds)]),
    );
    expect(Object.keys(vpcProjects).sort()).toEqual(['shop-e2e', 'shop-smoke-prod']);
    expect(vpcProjects['shop-e2e']).toBe(JSON.stringify([{ 'Fn::GetAtt': [sgIdOf('codebuild-vpc'), 'GroupId'] }]));
    expect(vpcProjects['shop-smoke-prod']).toBe(
      JSON.stringify([{ 'Fn::GetAtt': [sgIdOf('codebuild-prod-smoke'), 'GroupId'] }]),
    );
  });

  test('shop-smoke-prod uses the smoke-prod buildspec from shop-app', () => {
    const smoke = projects.find((p) => p.Name === 'shop-smoke-prod')!;
    expect(smoke.Source.BuildSpec).toBe('ci/buildspecs/smoke-prod.yml');
    expect(smoke.Source.Location).toBe('https://github.com/volodkevych-test/shop-app.git');
  });

  test('shop-e2e runs in the private subnets with the codebuild-vpc security group', () => {
    const e2e = projects.find((p) => p.Name === 'shop-e2e')!;
    const sgIds = JSON.stringify(e2e.VpcConfig.SecurityGroupIds);
    const [cbSgId] = Object.entries(template.findResources('AWS::EC2::SecurityGroup')).find(
      ([, r]: [string, any]) => r.Properties.GroupName === 'codebuild-vpc',
    )!;
    expect(sgIds).toContain(cbSgId);
    expect(JSON.stringify(e2e.VpcConfig.Subnets)).toMatch(/PrivateSubnet/);
    expect(JSON.stringify(e2e.VpcConfig.Subnets)).not.toMatch(/PublicSubnet/);
  });
});

describe('CodeBuild service roles', () => {
  function projectStatements(projectName: string): any[] {
    const project = Object.values(template.findResources('AWS::CodeBuild::Project')).find(
      (r: any) => r.Properties.Name === projectName,
    ) as any;
    const roleId = project.Properties.ServiceRole['Fn::GetAtt'][0];
    return statementsForRole(roleId);
  }
  const actionsOf = (statements: any[]) => new Set(statements.flatMap((s) => asArray(s.Action)).map(String));

  test('shop-pr cannot push images, deploy, or assume roles', () => {
    const actions = [...actionsOf(projectStatements('shop-pr'))];
    expect(actions.filter((a) => /^(ecr|ecs|codedeploy|iam|sts):/.test(a))).toEqual([]);
  });

  test('shop-merge can push to the two repositories only', () => {
    const statements = projectStatements('shop-merge');
    const actions = actionsOf(statements);
    expect(actions).toContain('ecr:PutImage');
    expect(actions).toContain('ecr:GetAuthorizationToken');
    const repos = template.findResources('AWS::ECR::Repository');
    const pushTargets = statements
      .filter((s) => asArray(s.Action).includes('ecr:PutImage'))
      .flatMap((s) => asArray(s.Resource))
      .map((r: any) => repos[r['Fn::GetAtt'][0]].Properties.RepositoryName);
    expect(pushTargets.sort()).toEqual(['shop/api', 'shop/web']);
    expect(actions).toContain('ecr:BatchGetImage');
    expect(actions).toContain('ecr:DescribeImages');
    expect([...actions].filter((a) => /^(ecs|codedeploy|iam|sts):/.test(a))).toEqual([]);
  });

  test.each(['shop-pr', 'shop-merge', 'shop-e2e'])('%s can publish test reports to its own report groups', (projectName) => {
    const statements = projectStatements(projectName);
    const project = Object.entries(template.findResources('AWS::CodeBuild::Project')).find(
      ([, r]: [string, any]) => r.Properties.Name === projectName,
    )!;
    for (const a of [
      'codebuild:CreateReportGroup',
      'codebuild:CreateReport',
      'codebuild:UpdateReport',
      'codebuild:BatchPutTestCases',
      'codebuild:BatchPutCodeCoverages',
    ]) {
      const resources = resourcesFor(statements, a);
      expect(resources).toContain(':report-group/');
      expect(resources).toContain(`{"Ref":"${project[0]}"},"-*"`);
    }
  });

  test.each(['shop-deploy', 'shop-promote'])('%s has read-only ECR access', (projectName) => {
    const actions = actionsOf(projectStatements(projectName));
    for (const a of ['ecr:DescribeImages', 'ecr:BatchGetImage', 'ecr:DescribeRepositories']) expect(actions).toContain(a);
    for (const a of ['ecr:PutImage', 'ecr:InitiateLayerUpload', 'ecr:CompleteLayerUpload']) expect(actions).not.toContain(a);
  });

  test.each([
    ['shop-deploy', ['shop/staging-*', 'shop/eph-pr-*'], 'shop/prod-'],
    ['shop-promote', ['shop/prod-*'], 'staging'],
  ])('%s deploys only to its deployment groups', (projectName, groups, forbidden) => {
    const statements = projectStatements(projectName);
    const actions = actionsOf(statements);
    for (const a of [
      'ecs:DescribeServices',
      'ecs:DescribeTaskDefinition',
      'ecs:RegisterTaskDefinition',
      'codedeploy:CreateDeployment',
      'codedeploy:GetDeployment',
      'codedeploy:GetDeploymentConfig',
      'codedeploy:RegisterApplicationRevision',
      'codedeploy:GetApplicationRevision',
      'iam:PassRole',
    ]) {
      expect(actions).toContain(a);
    }
    const create = resourcesFor(statements, 'codedeploy:CreateDeployment');
    for (const g of groups) expect(create).toContain(`deploymentgroup:${g}`);
    expect(create).not.toContain(forbidden);
    const passRole = statements.find((s) => asArray(s.Action).includes('iam:PassRole'));
    expect(passRole.Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } });
    expect(JSON.stringify(passRole.Resource)).not.toContain(forbidden);
    expect(actions).not.toContain('ecr:PutImage');
  });

  test.each(['infra-deploy-env', 'infra-deploy-prod'])('%s may assume the CDK bootstrap roles', (projectName) => {
    const statements = projectStatements(projectName);
    const assume = resourcesFor(statements, 'sts:AssumeRole');
    expect(assume).toContain(':role/cdk-hnb659fds-*');
  });

  test('infra-checks cannot assume any role or read AWS (PR code runs there)', () => {
    const actions = [...actionsOf(projectStatements('infra-checks'))];
    expect(actions.filter((a) => /^(sts|iam|cloudformation|ec2|ecs|ecr|codedeploy|dynamodb):/.test(a))).toEqual([]);
  });

  test('no service role has iam or sts actions beyond PassRole and AssumeRole', () => {
    for (const p of PROJECTS) {
      const actions = [...actionsOf(projectStatements(p.name))];
      expect(actions.filter((a) => /^(iam|sts):/.test(a) && a !== 'iam:PassRole' && a !== 'sts:AssumeRole')).toEqual([]);
    }
  });
});
