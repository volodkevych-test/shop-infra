import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { STATIC_ENVS, envFromContext, imageTagFromContext } from '../config/envs';
import { SHARED_STACK_NAME, envStackName } from './contracts';
import { EnvStack } from './env-stack';
import { applyEnvSuppressions, applySharedSuppressions } from './nag-suppressions';
import { SharedStack } from './shared-stack';

const REGION = 'us-west-2';

export interface BuiltApp {
  readonly shared?: SharedStack;
  readonly envStacks: readonly EnvStack[];
}

/**
 * Stacks are account-agnostic (only the region is fixed) so no account ID is ever
 * rendered into a template. Env stacks consume the shared stack through fixed export names and
 * deliberately have no CDK stack dependency on it, so `cdk deploy shop-env-<env>` never deploys
 * the shared stack as a side effect. Deploy `shop-shared` first.
 *
 * With `-c env=eph-pr-<n> -c slot=<10..19>` only that ephemeral env stack is synthesized.
 */
export function buildApp(app: App): BuiltApp {
  const env = { region: REGION };
  const imageTag = imageTagFromContext(app);
  const selected = envFromContext(app);

  Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

  if (selected?.kind === 'ephemeral') {
    const stack = new EnvStack(app, envStackName(selected.name), { env, envConfig: selected, imageTag });
    applyEnvSuppressions(stack);
    return { envStacks: [stack] };
  }

  const shared = new SharedStack(app, SHARED_STACK_NAME, { env, description: 'Shared network, CI and deployment resources for the shop' });
  applySharedSuppressions(shared);
  const envStacks = STATIC_ENVS.map((envConfig) => {
    const stack = new EnvStack(app, envStackName(envConfig.name), {
      env,
      envConfig,
      imageTag,
      description: `Shop environment ${envConfig.name}`,
    });
    applyEnvSuppressions(stack);
    return stack;
  });
  return { shared, envStacks };
}
