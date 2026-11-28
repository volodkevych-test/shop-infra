import { App, Stack, Token } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { buildApp } from '../lib/build-app';
import { propsOf, synthApp } from './helpers';

const ACCOUNT_ID_PATTERN = /\b\d{12}\b/;

function templatesOf(app: App): Record<string, unknown> {
  const assembly = app.synth();
  return Object.fromEntries(assembly.stacks.map((s) => [s.stackName, s.template]));
}

describe('app', () => {
  test('synthesizes shared, prod and three staging stacks by default', () => {
    const { app } = synthApp();
    expect(Object.keys(templatesOf(app)).sort()).toEqual(
      ['shop-env-prod', 'shop-env-staging-1', 'shop-env-staging-2', 'shop-env-staging-3', 'shop-shared'].sort(),
    );
  });

  test('ephemeral context synthesizes only that env stack', () => {
    const { app, shared, envStacks } = synthApp({ env: 'eph-pr-42', slot: '12' });
    expect(shared).toBeUndefined();
    expect(envStacks.map((s) => s.stackName)).toEqual(['shop-env-eph-pr-42']);
    const template = Template.fromStack(envStacks[0]);
    const ports = propsOf(template, 'AWS::ElasticLoadBalancingV2::Listener')
      .map((l) => l.Port)
      .sort();
    expect(ports).toEqual([10120, 10121, 10122, 10123]);
    template.hasResourceProperties('AWS::CodeDeploy::DeploymentGroup', {
      DeploymentGroupName: 'eph-pr-42-web',
      DeploymentConfigName: 'CodeDeployDefault.ECSAllAtOnce',
    });
    template.hasResource('AWS::DynamoDB::Table', { DeletionPolicy: 'Delete' });
    expect(Object.keys(templatesOf(app))).toEqual(['shop-env-eph-pr-42']);
  });

  test('ephemeral context rejects slots outside 10..19', () => {
    expect(() => synthApp({ env: 'eph-pr-42', slot: '3' })).toThrow(/slot/);
  });

  test('imageTag context is ignored: task definitions always use the bootstrap tag', () => {
    const { envStacks } = synthApp({ imageTag: 'f'.repeat(40) });
    const images = propsOf(Template.fromStack(envStacks[0]), 'AWS::ECS::TaskDefinition').map((d) =>
      JSON.stringify(d.ContainerDefinitions[0].Image),
    );
    expect(images.every((i) => i.includes(':bootstrap'))).toBe(true);
  });

  test('cdk-nag AwsSolutions reports no unacknowledged findings', () => {
    for (const context of [{}, { env: 'eph-pr-7', slot: '19' }] as Record<string, string>[]) {
      const app = new App({ context });
      buildApp(app);
      const report = new AwsSolutionsChecks(app).validateScope(app);
      const findings = report.violations.flatMap((v) =>
        v.violatingResources.map((r) => `${v.ruleName} ${r.constructPath}`),
      );
      expect(findings).toEqual([]);
    }
  });

  describe('no AWS account ID in any template', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    test.each<Record<string, string>>([{}, { env: 'eph-pr-5', slot: '10' }])('context %p', (context) => {
      process.env.CDK_DEFAULT_ACCOUNT = '9'.repeat(12);
      process.env.CDK_DEFAULT_REGION = 'us-west-2';
      const { app } = synthApp(context);
      const serialized = JSON.stringify(templatesOf(app));
      expect(serialized).not.toMatch(ACCOUNT_ID_PATTERN);
      for (const stack of app.node.children.filter(Stack.isStack)) {
        expect(Token.isUnresolved(stack.account)).toBe(true);
      }
    });
  });
});

test('env stacks do not depend on the shared stack, so deploying one never deploys shop-shared', () => {
  const { envStacks } = synthApp();
  for (const stack of envStacks) {
    expect(stack.dependencies.map((d) => d.stackName)).toEqual([]);
  }
});
