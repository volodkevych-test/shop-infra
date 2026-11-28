import { Stack, Validations } from 'aws-cdk-lib';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { IConstruct } from 'constructs';
import { SharedStack } from './shared-stack';

const NAG = 'AwsSolutions-';
/** Fixed construct id CDK uses for the AwsCustomResource singleton function. */
const AWS_CUSTOM_RESOURCE_PROVIDER_ID = 'AWS679f53fac002430cb0da5b7982bd2287';

function acknowledge(construct: IConstruct, rule: string, reason: string): void {
  Validations.of(construct).acknowledge({ id: `${NAG}${rule}`, reason });
}

/**
 * Wildcards in CI roles are limited to name prefixes of resources this app owns
 * (shop-<env>-*, /aws/codebuild/<project>, /shop/*, report groups) plus the few
 * actions that do not support resource-level permissions. test/iam-wildcards.test.ts
 * pins the exact set so these acknowledgements cannot hide new wildcards.
 */
const CI_ROLE_WILDCARDS =
  'Wildcards are scoped to resource-name prefixes owned by this app (env names, project log streams, ' +
  'report groups, /shop/* parameters, artifact bucket prefixes) or to actions without resource-level ' +
  'permissions (ecr:GetAuthorizationToken, ecs:RegisterTaskDefinition, ecs:DescribeTaskDefinition, ' +
  'VPC network-interface actions). The exact set is pinned by unit tests.';

export function applySharedSuppressions(stack: SharedStack): void {
  acknowledge(
    stack.alb,
    'ELB2',
    'Internal sandbox ALB. Access logs would need a log bucket policy that names a regional ELB principal; deferred.',
  );
  acknowledge(
    stack.artifactBucket,
    'S1',
    'Bucket holds CI reports and timing records only; server access logs would need a second bucket and are not needed.',
  );
  for (const project of Object.values(stack.projects)) {
    acknowledge(project, 'CB4', 'Build artifacts and logs use the AWS managed key; no customer managed key is required.');
    // Covers the service role policy and, for VPC projects, the network-interface policy.
    acknowledge(project, 'IAM5', CI_ROLE_WILDCARDS);
  }
  // Singleton Lambda behind the AwsCustomResource that seeds the lease table.
  const seedProvider = stack.node.tryFindChild(AWS_CUSTOM_RESOURCE_PROVIDER_ID);
  if (seedProvider) {
    acknowledge(seedProvider, 'L1', 'Runtime is chosen and maintained by the CDK AwsCustomResource provider.');
    acknowledge(
      seedProvider,
      'IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
      'CDK-managed provider role; the managed policy only grants CloudWatch Logs writes.',
    );
  }
  for (const role of stack.node.findAll().filter((c): c is iam.Role => c instanceof iam.Role)) {
    if (role.node.id.startsWith('gh-')) {
      acknowledge(role, 'IAM5', CI_ROLE_WILDCARDS);
    }
  }
}

export function applyEnvSuppressions(stack: Stack): void {
  for (const construct of stack.node.findAll()) {
    if (construct instanceof ecs.TaskDefinition) {
      acknowledge(construct, 'ECS2', 'Environment variables hold non-secret configuration (ports, table name, URLs).');
      const executionRole = construct.executionRole;
      if (executionRole) {
        acknowledge(
          executionRole,
          'IAM5[Resource::*]',
          'ecr:GetAuthorizationToken does not support resource-level permissions.',
        );
      }
    }
    if (construct instanceof codedeploy.EcsDeploymentGroup) {
      acknowledge(
        construct.role,
        'IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/AWSCodeDeployRoleForECS]',
        'AWS managed policy documented for CodeDeploy ECS blue/green service roles.',
      );
    }
  }
}
