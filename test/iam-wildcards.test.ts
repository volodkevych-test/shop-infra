import { Template } from 'aws-cdk-lib/assertions';
import { defaultApp, propsOf } from './helpers';

/**
 * The cdk-nag IAM5 acknowledgements on CI roles are broad, so this pins every
 * statement with `Resource: "*"` to actions that have no resource-level permissions.
 */
const ACTIONS_WITHOUT_RESOURCE_SCOPE = new Set([
  'ecr:GetAuthorizationToken',
  'ecs:DescribeTaskDefinition',
  'ecs:RegisterTaskDefinition',
  'ec2:CreateNetworkInterface',
  'ec2:DescribeDhcpOptions',
  'ec2:DescribeNetworkInterfaces',
  'ec2:DeleteNetworkInterface',
  'ec2:DescribeSubnets',
  'ec2:DescribeSecurityGroups',
  'ec2:DescribeVpcs',
]);

test.each(['shared', 'prod', 'staging-1', 'staging-2', 'staging-3'])('%s: Resource "*" only for unscoped actions', (name) => {
  const { shared, envStacks } = defaultApp();
  const stack = name === 'shared' ? shared! : envStacks.find((s) => s.envConfig.name === name)!;
  const statements = propsOf(Template.fromStack(stack), 'AWS::IAM::Policy').flatMap((p) => p.PolicyDocument.Statement);
  for (const s of statements.filter((s) => [s.Resource].flat().includes('*'))) {
    for (const action of [s.Action].flat()) {
      expect(ACTIONS_WITHOUT_RESOURCE_SCOPE).toContain(action);
    }
  }
  for (const s of statements) {
    for (const action of [s.Action].flat()) {
      expect(action).not.toMatch(/^[a-z0-9-]+:\*$|^\*$/);
    }
  }
});
