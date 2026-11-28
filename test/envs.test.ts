import { App } from 'aws-cdk-lib';
import {
  ALL_AT_ONCE,
  CANARY_10_PERCENT_5_MINUTES,
  STATIC_ENVS,
  envFromContext,
  ephemeralEnv,
  imageTagFromContext,
  ports,
} from '../config/envs';

describe('ports', () => {
  test.each([
    [0, { webProd: 10000, webTest: 10001, apiProd: 10002, apiTest: 10003 }],
    [2, { webProd: 10020, webTest: 10021, apiProd: 10022, apiTest: 10023 }],
    [19, { webProd: 10190, webTest: 10191, apiProd: 10192, apiTest: 10193 }],
  ])('slot %d', (slot, expected) => {
    expect(ports(slot)).toEqual(expected);
  });

  test.each([-1, 20, 1.5, Number.NaN])('rejects slot %p', (slot) => {
    expect(() => ports(slot)).toThrow(/slot/);
  });
});

describe('STATIC_ENVS', () => {
  test('prod and three staging envs with the contract settings', () => {
    expect(STATIC_ENVS).toEqual([
      { name: 'prod', slot: 0, kind: 'prod', desiredCount: 2, deploymentConfig: CANARY_10_PERCENT_5_MINUTES },
      { name: 'staging-1', slot: 1, kind: 'staging', desiredCount: 1, deploymentConfig: ALL_AT_ONCE },
      { name: 'staging-2', slot: 2, kind: 'staging', desiredCount: 1, deploymentConfig: ALL_AT_ONCE },
      { name: 'staging-3', slot: 3, kind: 'staging', desiredCount: 1, deploymentConfig: ALL_AT_ONCE },
    ]);
  });

  test('deployment config names match CodeDeploy built-ins', () => {
    expect(CANARY_10_PERCENT_5_MINUTES).toBe('CodeDeployDefault.ECSCanary10Percent5Minutes');
    expect(ALL_AT_ONCE).toBe('CodeDeployDefault.ECSAllAtOnce');
  });
});

describe('ephemeralEnv', () => {
  test('builds an ephemeral env', () => {
    expect(ephemeralEnv(42, 12)).toEqual({
      name: 'eph-pr-42',
      slot: 12,
      kind: 'ephemeral',
      desiredCount: 1,
      deploymentConfig: ALL_AT_ONCE,
    });
  });

  test.each([9, 20, 0, 3, 10.5])('rejects slot %p outside 10..19', (slot) => {
    expect(() => ephemeralEnv(1, slot)).toThrow(/slot/);
  });

  test.each([0, -3, 1.2, 10_000_000])('rejects PR number %p', (pr) => {
    expect(() => ephemeralEnv(pr, 10)).toThrow(/PR number/);
  });
});

describe('envFromContext', () => {
  const appWith = (context: Record<string, string>) => new App({ context });

  test('no env context selects nothing', () => {
    expect(envFromContext(appWith({}))).toBeUndefined();
  });

  test('static env name', () => {
    expect(envFromContext(appWith({ env: 'staging-2' }))).toEqual(STATIC_ENVS[2]);
  });

  test('ephemeral env with slot', () => {
    expect(envFromContext(appWith({ env: 'eph-pr-7', slot: '15' }))).toEqual(ephemeralEnv(7, 15));
  });

  test('ephemeral env without slot fails', () => {
    expect(() => envFromContext(appWith({ env: 'eph-pr-7' }))).toThrow(/slot/);
  });

  test('ephemeral env with non-numeric slot fails', () => {
    expect(() => envFromContext(appWith({ env: 'eph-pr-7', slot: 'abc' }))).toThrow(/slot/);
  });

  test('unknown env fails', () => {
    expect(() => envFromContext(appWith({ env: 'qa' }))).toThrow(/Unknown env/);
  });
});

describe('imageTagFromContext', () => {
  test('defaults to bootstrap', () => {
    expect(imageTagFromContext(new App())).toBe('bootstrap');
  });

  test('accepts a tree sha', () => {
    const sha = 'a'.repeat(40);
    expect(imageTagFromContext(new App({ context: { imageTag: sha } }))).toBe(sha);
  });

  test('rejects invalid tags', () => {
    expect(() => imageTagFromContext(new App({ context: { imageTag: 'bad tag;rm' } }))).toThrow(/imageTag/);
  });
});
