import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/build-app';
import { SharedStack } from '../lib/shared-stack';
import { EnvStack } from '../lib/env-stack';

export interface SynthResult {
  readonly app: App;
  readonly shared?: SharedStack;
  readonly envStacks: readonly EnvStack[];
}

export function synthApp(context: Record<string, string> = {}): SynthResult {
  const app = new App({ context });
  const result = buildApp(app);
  return { app, ...result };
}

let cached: SynthResult | undefined;
export function defaultApp(): SynthResult {
  cached ??= synthApp();
  return cached;
}

export function sharedTemplate(): Template {
  const { shared } = defaultApp();
  if (!shared) throw new Error('shared stack missing');
  return Template.fromStack(shared);
}

export function envTemplate(name: string): Template {
  const stack = defaultApp().envStacks.find((s) => s.envConfig.name === name);
  if (!stack) throw new Error(`env stack ${name} missing`);
  return Template.fromStack(stack);
}

/** All resources of a given type, as an array of their Properties. */
export function propsOf(template: Template, type: string): Record<string, any>[] {
  return Object.values(template.findResources(type)).map((r: any) => r.Properties ?? {});
}

export const OPEN_IPV4 = '0.0.0.0/0';
export const OPEN_IPV6 = '::/0';
