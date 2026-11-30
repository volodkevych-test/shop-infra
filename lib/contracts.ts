/** Names and identifiers shared with the CI scripts and the application repo. */

export const GITHUB_ORG = 'volodkevych-test';
export const APP_REPO = 'shop-app';
export const INFRA_REPO = 'shop-infra';
export type RepoName = typeof APP_REPO | typeof INFRA_REPO;
/** Clone URL used as the CodeBuild source location (and sent by the GitHub action as the override). */
export const githubRepoUrl = (repo: RepoName): string => `https://github.com/${GITHUB_ORG}/${repo}.git`;

export const SHARED_STACK_NAME = 'shop-shared';
export const envStackName = (env: string): string => `shop-env-${env}`;

export const CLUSTER_NAME = 'shop';
export const CODEDEPLOY_APP_NAME = 'shop';
export const WEB_REPOSITORY = 'shop/web';
export const API_REPOSITORY = 'shop/api';
export const LEASE_TABLE_NAME = 'env-leases';
export const WEB_CONTAINER_PORT = 3000;
export const API_CONTAINER_PORT = 8080;
export const WEB_HEALTH_PATH = '/api/health';
export const API_HEALTH_PATH = '/health';

export const SSM_ALB_DNS = '/shop/alb/dns';
export const SSM_ARTIFACT_BUCKET = '/shop/artifact-bucket';
export const SSM_PREFIX = '/shop/';

/**
 * Lease slots seeded into env-leases. Ephemeral slot ids map to env slots 10..19.
 * `prod` is a cross-repo lock: GitHub concurrency groups cannot span repositories, so both
 * release workflows take it before changing production.
 */
export const LEASE_SLOTS: readonly { slot: string; pool: 'prod' | 'staging' | 'ephemeral' }[] = [
  { slot: 'prod', pool: 'prod' },
  ...[1, 2, 3].map((n) => ({ slot: `staging-${n}`, pool: 'staging' as const })),
  ...Array.from({ length: 10 }, (_, i) => ({ slot: `eph-${10 + i}`, pool: 'ephemeral' as const })),
];

/** Stable CloudFormation export names published by the shared stack and imported by env stacks. */
export const EXPORTS = {
  vpcId: 'shop-shared:VpcId',
  privateSubnetIds: 'shop-shared:PrivateSubnetIds',
  privateRouteTableIds: 'shop-shared:PrivateRouteTableIds',
  albArn: 'shop-shared:AlbArn',
  albDns: 'shop-shared:AlbDns',
  albSecurityGroupId: 'shop-shared:AlbSecurityGroupId',
  codeBuildSecurityGroupId: 'shop-shared:CodeBuildSecurityGroupId',
  prodSmokeSecurityGroupId: 'shop-shared:ProdSmokeSecurityGroupId',
  artifactBucketName: 'shop-shared:ArtifactBucketName',
} as const;

export type ProjectName =
  | 'shop-pr'
  | 'shop-merge'
  | 'shop-deploy'
  | 'shop-e2e'
  | 'shop-promote'
  | 'shop-smoke-prod'
  | 'infra-checks'
  | 'infra-deploy-env'
  | 'infra-deploy-prod';

export interface ProjectSpec {
  readonly name: ProjectName;
  readonly repo: RepoName;
  readonly buildspec: string;
  readonly privileged: boolean;
  /** Projects that run in the VPC. The security group decides which env listeners they can reach. */
  readonly vpcSecurityGroup?: CiSecurityGroupName;
}

/** `codebuild-vpc` reaches staging and ephemeral listeners only; `codebuild-prod-smoke` only prod. */
export type CiSecurityGroupName = 'codebuild-vpc' | 'codebuild-prod-smoke';

export const PROJECTS: readonly ProjectSpec[] = [
  { name: 'shop-pr', repo: APP_REPO, buildspec: 'ci/buildspecs/pr.yml', privileged: true },
  { name: 'shop-merge', repo: APP_REPO, buildspec: 'ci/buildspecs/merge.yml', privileged: true },
  { name: 'shop-deploy', repo: APP_REPO, buildspec: 'ci/buildspecs/deploy.yml', privileged: false },
  {
    name: 'shop-e2e',
    repo: APP_REPO,
    buildspec: 'ci/buildspecs/e2e.yml',
    privileged: false,
    vpcSecurityGroup: 'codebuild-vpc',
  },
  { name: 'shop-promote', repo: APP_REPO, buildspec: 'ci/buildspecs/promote.yml', privileged: false },
  {
    name: 'shop-smoke-prod',
    repo: APP_REPO,
    buildspec: 'ci/buildspecs/smoke-prod.yml',
    privileged: false,
    vpcSecurityGroup: 'codebuild-prod-smoke',
  },
  { name: 'infra-checks', repo: INFRA_REPO, buildspec: 'ci/buildspecs/checks.yml', privileged: false },
  { name: 'infra-deploy-env', repo: INFRA_REPO, buildspec: 'ci/buildspecs/deploy-env.yml', privileged: false },
  { name: 'infra-deploy-prod', repo: INFRA_REPO, buildspec: 'ci/buildspecs/deploy-prod.yml', privileged: false },
];

export type GitHubTrigger = 'pull_request' | 'merge_queue' | 'production';

export interface GitHubRoleSpec {
  readonly name: string;
  readonly repo: RepoName;
  readonly trigger: GitHubTrigger;
  readonly projects: readonly ProjectName[];
  /** Read/update access to the env-leases table. */
  readonly leases: boolean;
  /** Read /shop/* parameters and write timing records to the artifact bucket. */
  readonly ciState: boolean;
}

export const GITHUB_ROLES: readonly GitHubRoleSpec[] = [
  { name: 'gh-shop-pr', repo: APP_REPO, trigger: 'pull_request', projects: ['shop-pr'], leases: false, ciState: false },
  {
    name: 'gh-shop-queue',
    repo: APP_REPO,
    trigger: 'merge_queue',
    projects: ['shop-merge', 'shop-deploy', 'shop-e2e'],
    leases: true,
    ciState: true,
  },
  {
    name: 'gh-shop-prod',
    repo: APP_REPO,
    trigger: 'production',
    projects: ['shop-promote', 'shop-smoke-prod'],
    leases: true,
    ciState: true,
  },
  { name: 'gh-infra-pr', repo: INFRA_REPO, trigger: 'pull_request', projects: ['infra-checks'], leases: false, ciState: false },
  {
    name: 'gh-infra-queue',
    repo: INFRA_REPO,
    trigger: 'merge_queue',
    projects: ['infra-deploy-env', 'shop-deploy', 'shop-e2e'],
    leases: true,
    ciState: true,
  },
  {
    name: 'gh-infra-prod',
    repo: INFRA_REPO,
    trigger: 'production',
    projects: ['infra-deploy-prod', 'shop-e2e', 'shop-smoke-prod'],
    leases: true,
    ciState: true,
  },
];

/**
 * Public GitHub numeric ids. Both repos use GitHub's immutable OIDC subject format
 * (`<owner>@<owner-id>/<repo>@<repo-id>`), which survives repo or org renames.
 */
export const GITHUB_ORG_ID = '362438557';
export const GITHUB_REPO_IDS: Readonly<Record<RepoName, string>> = {
  [APP_REPO]: '1475904509',
  [INFRA_REPO]: '1475904908',
};

/**
 * OIDC `sub` claim for a role, matching the repos' custom subject template
 * (`include_claim_keys: ["repo", "context", "event_name"]`). This is the single place to adjust
 * if the empirically observed format differs. Merge-queue subjects contain a per-group ref
 * suffix, so they need StringLike.
 */
export function githubSubject(repo: RepoName, trigger: GitHubTrigger): { operator: 'StringEquals' | 'StringLike'; sub: string } {
  const prefix = `repo:${GITHUB_ORG}@${GITHUB_ORG_ID}/${repo}@${GITHUB_REPO_IDS[repo]}`;
  switch (trigger) {
    case 'pull_request':
      return { operator: 'StringEquals', sub: `${prefix}:pull_request:event_name:pull_request` };
    case 'merge_queue':
      return { operator: 'StringLike', sub: `${prefix}:ref:refs/heads/gh-readonly-queue/main/*:event_name:merge_group` };
    case 'production':
      return { operator: 'StringEquals', sub: `${prefix}:environment:production:event_name:push` };
  }
}
