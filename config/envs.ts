import { App } from 'aws-cdk-lib';

export const CANARY_10_PERCENT_5_MINUTES = 'CodeDeployDefault.ECSCanary10Percent5Minutes';
export const ALL_AT_ONCE = 'CodeDeployDefault.ECSAllAtOnce';

export type DeploymentConfigName = typeof CANARY_10_PERCENT_5_MINUTES | typeof ALL_AT_ONCE;
export type EnvKind = 'prod' | 'staging' | 'ephemeral';

export interface EnvConfig {
  readonly name: string;
  readonly slot: number;
  readonly kind: EnvKind;
  readonly desiredCount: number;
  readonly deploymentConfig: DeploymentConfigName;
}

export interface Ports {
  readonly webProd: number;
  readonly webTest: number;
  readonly apiProd: number;
  readonly apiTest: number;
}

export const DEFAULT_IMAGE_TAG = 'bootstrap';

const BASE_PORT = 10000;
const PORTS_PER_SLOT = 10;
const MAX_SLOT = 19;
const EPHEMERAL_SLOT_MIN = 10;
const EPHEMERAL_SLOT_MAX = 19;
const MAX_PR_NUMBER = 999_999;
const EPHEMERAL_ENV_PATTERN = /^eph-pr-(\d+)$/;
const IMAGE_TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

function assertSlot(slot: number, min: number, max: number): void {
  if (!Number.isInteger(slot) || slot < min || slot > max) {
    throw new Error(`Invalid slot ${slot}: expected an integer in ${min}..${max}`);
  }
}

/** Listener ports for an env slot: web prod 10000+10s, web test +1, api prod +2, api test +3. */
export function ports(slot: number): Ports {
  assertSlot(slot, 0, MAX_SLOT);
  const base = BASE_PORT + PORTS_PER_SLOT * slot;
  return { webProd: base, webTest: base + 1, apiProd: base + 2, apiTest: base + 3 };
}

export const STATIC_ENVS: readonly EnvConfig[] = [
  { name: 'prod', slot: 0, kind: 'prod', desiredCount: 2, deploymentConfig: CANARY_10_PERCENT_5_MINUTES },
  { name: 'staging-1', slot: 1, kind: 'staging', desiredCount: 1, deploymentConfig: ALL_AT_ONCE },
  { name: 'staging-2', slot: 2, kind: 'staging', desiredCount: 1, deploymentConfig: ALL_AT_ONCE },
  { name: 'staging-3', slot: 3, kind: 'staging', desiredCount: 1, deploymentConfig: ALL_AT_ONCE },
];

export function ephemeralEnv(prNumber: number, slot: number): EnvConfig {
  if (!Number.isInteger(prNumber) || prNumber < 1 || prNumber > MAX_PR_NUMBER) {
    throw new Error(`Invalid PR number ${prNumber}: expected an integer in 1..${MAX_PR_NUMBER}`);
  }
  assertSlot(slot, EPHEMERAL_SLOT_MIN, EPHEMERAL_SLOT_MAX);
  return { name: `eph-pr-${prNumber}`, slot, kind: 'ephemeral', desiredCount: 1, deploymentConfig: ALL_AT_ONCE };
}

function parseIntegerContext(value: unknown, label: string): number {
  const text = String(value);
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid ${label} "${text}": expected a non-negative integer`);
  }
  return Number(text);
}

/**
 * Resolves the env selected with `-c env=<name>` (and `-c slot=<n>` for ephemeral envs).
 * Returns undefined when no env is selected.
 */
export function envFromContext(app: App): EnvConfig | undefined {
  const name: unknown = app.node.tryGetContext('env');
  if (name === undefined) {
    return undefined;
  }
  const envName = String(name);
  const staticEnv = STATIC_ENVS.find((e) => e.name === envName);
  if (staticEnv) {
    return staticEnv;
  }
  const match = EPHEMERAL_ENV_PATTERN.exec(envName);
  if (!match) {
    throw new Error(`Unknown env "${envName}": expected one of ${STATIC_ENVS.map((e) => e.name).join(', ')} or eph-pr-<n>`);
  }
  const slot: unknown = app.node.tryGetContext('slot');
  if (slot === undefined) {
    throw new Error(`Env "${envName}" requires -c slot=<${EPHEMERAL_SLOT_MIN}..${EPHEMERAL_SLOT_MAX}>`);
  }
  return ephemeralEnv(Number(match[1]), parseIntegerContext(slot, 'slot'));
}

export function imageTagFromContext(app: App): string {
  const tag: unknown = app.node.tryGetContext('imageTag');
  if (tag === undefined) {
    return DEFAULT_IMAGE_TAG;
  }
  const text = String(tag);
  if (!IMAGE_TAG_PATTERN.test(text)) {
    throw new Error(`Invalid imageTag "${text}"`);
  }
  return text;
}
