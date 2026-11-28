# shop-infra

AWS CDK (TypeScript) infrastructure for the [shop](https://github.com/volodkevych-test/shop-app) sample
application: a Next.js web front end and a Fastify API running on ECS Fargate, deployed blue/green with
AWS CodeDeploy, built and tested by AWS CodeBuild and triggered from GitHub Actions.

## Stacks

| Stack | Contents |
|---|---|
| `shop-shared` | VPC (2 AZs, public + private subnets, 1 NAT gateway, flow logs), ECS cluster `shop`, internal ALB, ECR repositories `shop/web` and `shop/api`, artifact bucket, `env-leases` table (seeded with the lease slots), SSM parameters, CodeDeploy application `shop`, the 8 CodeBuild projects, the GitHub OIDC provider and roles |
| `shop-env-<env>` | One application environment: web and api Fargate services, blue/green target groups, prod and test listeners on the shared ALB, alarms, CodeDeploy deployment groups, DynamoDB table `shop-<env>` |

Environments (`config/envs.ts`):

| Env | Slot | Desired count | Deployment config |
|---|---|---|---|
| `prod` | 0 | 2 | `CodeDeployDefault.ECSCanary10Percent5Minutes`, rollback on alarms |
| `staging-1..3` | 1..3 | 1 | `CodeDeployDefault.ECSAllAtOnce` |
| `eph-pr-<n>` | 10..19 | 1 | `CodeDeployDefault.ECSAllAtOnce` |

Listener ports for slot `s`: web prod `10000+10s`, web test `+1`, api prod `+2`, api test `+3`.
For example `staging-2` uses 10020-10023.

Env stacks read the shared stack through fixed CloudFormation exports (`shop-shared:VpcId`,
`shop-shared:PrivateSubnetIds`, `shop-shared:PrivateRouteTableIds`, `shop-shared:AlbArn`,
`shop-shared:AlbDns`, `shop-shared:AlbSecurityGroupId`, `shop-shared:CodeBuildSecurityGroupId`,
`shop-shared:ArtifactBucketName`), so an env stack can be synthesized and deployed on its own.

### CodeBuild projects

| Project | Source repo | Buildspec | Notes |
|---|---|---|---|
| `shop-pr` | shop-app | `ci/buildspecs/pr.yml` | privileged (Docker), no push, no deploy |
| `shop-merge` | shop-app | `ci/buildspecs/merge.yml` | privileged, pushes to ECR |
| `shop-deploy` | shop-app | `ci/buildspecs/deploy.yml` | CodeDeploy to `staging-*` and `eph-pr-*` only |
| `shop-e2e` | shop-app | `ci/buildspecs/e2e.yml` | runs in the private subnets (the only project that can reach the ALB) |
| `shop-promote` | shop-app | `ci/buildspecs/promote.yml` | CodeDeploy to `prod-*` only |
| `infra-checks` | shop-infra | `ci/buildspecs/checks.yml` | may assume only the read-only CDK lookup role (for `cdk diff`) |
| `infra-deploy-env` | shop-infra | `ci/buildspecs/deploy-env.yml` | may assume the CDK bootstrap roles |
| `infra-deploy-prod` | shop-infra | `ci/buildspecs/deploy-prod.yml` | may assume the CDK bootstrap roles |

All projects use `aws/codebuild/standard:7.0` and have no webhook (GitHub Actions starts them with
per-build environment overrides such as `TARGET_ENV` and `TREE_SHA`). Every project gets
`ARTIFACT_BUCKET` and `AWS_REGION`; `shop-e2e` also gets `ALB_DNS`. The same values are in SSM at
`/shop/artifact-bucket` and `/shop/alb/dns`. Each project can write test reports to its own report
groups (`<project>-*`, e.g. `shop-pr-unit-tests`, `shop-e2e-e2e-tests`).

### Lease table

`env-leases` is seeded by the shared stack with one row per slot: `staging-1..3` (`pool=staging`) and
`eph-10..eph-19` (`pool=ephemeral`). The seed is a conditional put (`attribute_not_exists(slot)`) on
create and update, so redeploying the stack never overwrites a live lease, and rows are kept when the
stack is deleted.

### Task definitions and CloudFormation

The ECS services use the `CODE_DEPLOY` deployment controller. CloudFormation cannot update the task
definition of such a service, so the task definitions in the env stacks are deliberately fixed: the
image tag is always `bootstrap` and the container environment is fixed. Releases do not go through
CloudFormation. The deploy scripts copy the service's current task definition, swap the image,
register a new revision and roll it out with CodeDeploy.

Consequence: **changing container environment variables, CPU/memory or ports in `lib/env-stack.ts`
does not reach running services.** Apply such a change from the app side (in the task definition revision
that the deploy script registers), or replace the service (delete and recreate the env
stack, for non-prod envs).

## Usage

Requirements: Node.js 22, AWS credentials for the target account, region `us-west-2`.

```bash
npm ci
npm run build
npm test
npx cdk synth -q
```

The stacks are account-agnostic: the account is resolved by CloudFormation at deploy time and is never
written into templates. Do not commit `cdk.context.json` or `cdk.out` (both are ignored).

### Bootstrap and first deploy

Run these from a shell with AWS credentials for the target account. The CDK bootstrap (default
qualifier) must already exist in `us-west-2`; if not, run `npx cdk bootstrap` first. `shop-app` is
expected next to this repository (`../shop-app`).

```bash
# 0. Setup
cd shop-infra
export AWS_REGION=us-west-2 CDK_DEFAULT_REGION=us-west-2
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGISTRY="$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com"
npm ci

# 1. Shared stack (VPC, ALB, ECR, CodeBuild, OIDC roles, lease table)
npx cdk deploy shop-shared

# 2. Bootstrap images (tag "bootstrap", x86_64, built from the shop-app repo root)
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"
(cd ../shop-app &&
  docker build --platform linux/amd64 -f apps/web/Dockerfile -t "$REGISTRY/shop/web:bootstrap" . &&
  docker build --platform linux/amd64 -f apps/api/Dockerfile -t "$REGISTRY/shop/api:bootstrap" .)
docker push "$REGISTRY/shop/web:bootstrap"
docker push "$REGISTRY/shop/api:bootstrap"

# 3. Environments
npx cdk deploy shop-env-staging-1 shop-env-staging-2 shop-env-staging-3 shop-env-prod --require-approval never
```

If step 1 fails on the CodeBuild projects with a GitHub source-credentials error, import a GitHub
token for CodeBuild once and rerun step 1:

```bash
aws codebuild import-source-credentials --server-type GITHUB --auth-type PERSONAL_ACCESS_TOKEN --token "<token>"
```

Ephemeral env (only that stack is synthesized):

```bash
npx cdk deploy shop-env-eph-pr-42 -c env=eph-pr-42 -c slot=12
npx cdk destroy shop-env-eph-pr-42 -c env=eph-pr-42 -c slot=12
```

Env stacks have no CDK dependency on `shop-shared` (they use CloudFormation imports), so deploying an
env stack never deploys the shared stack. Deploy `shop-shared` first; CloudFormation rejects an env
stack whose imports do not exist yet.

## Security model

- **Private by default.** Tasks run in private subnets with no public IP. The ALB is internal. No
  security group allows ingress from `0.0.0.0/0` or `::/0`. The ALB security group only accepts each
  env's listener ports from the `codebuild-vpc` security group, and the api prod port from that env's
  web tasks. Task security groups only accept the ALB on the container port. Only `shop-e2e`, which
  runs in the VPC, can reach the ALB from CI.
- **Artifact bucket:** all four public access blocks, TLS-only bucket policy, SSE-S3, bucket-owner
  enforced object ownership.
- **No long-lived AWS keys in GitHub.** GitHub Actions uses OIDC. Every role requires
  `aud = sts.amazonaws.com` and a fixed `sub`:

  | Role | `sub` | May start |
  |---|---|---|
  | `gh-shop-pr` | `repo:volodkevych-test/shop-app:pull_request` | `shop-pr` |
  | `gh-shop-preview` | `repo:volodkevych-test/shop-app:pull_request` | `infra-deploy-env`, `shop-deploy`, `shop-e2e` |
  | `gh-shop-queue` | `repo:volodkevych-test/shop-app:ref:refs/heads/gh-readonly-queue/main/*` (StringLike) | `shop-merge`, `shop-deploy`, `shop-e2e` |
  | `gh-shop-prod` | `repo:volodkevych-test/shop-app:environment:production` | `shop-promote`, `shop-e2e` |
  | `gh-infra-pr` | `repo:volodkevych-test/shop-infra:pull_request` | `infra-checks` |
  | `gh-infra-queue` | `repo:volodkevych-test/shop-infra:ref:refs/heads/gh-readonly-queue/main/*` (StringLike) | `infra-deploy-env`, `shop-e2e` |
  | `gh-infra-prod` | `repo:volodkevych-test/shop-infra:environment:production` | `infra-deploy-prod`, `shop-e2e` |

  Roles can only call `codebuild:StartBuild` / `BatchGetBuilds` on their projects and
  `logs:GetLogEvents` on those projects' log streams. Preview, queue and prod roles can also read
  `/shop/*` parameters (`ssm:GetParameter`) and write timing records (`s3:PutObject` on
  `timings/*`). Preview and queue roles can read and update rows in `env-leases`
  (`GetItem`, `UpdateItem`, `Query`, `Scan`); they cannot create or delete rows.
- **Preview envs.** Preview deployments use a separate `gh-shop-preview` role instead of widening
  `gh-shop-pr`. Both roles trust the same `pull_request` subject, so any workflow running for a
  same-repository pull request can assume either; the split keeps the PR checks role minimal and makes
  preview access auditable on its own. Fork pull requests do not receive OIDC tokens, and outside
  contributors' workflows require approval. `infra-deploy-env` can deploy any env stack, so the
  restriction that preview runs only target `eph-pr-*` (and queue runs only `staging-*`) is
  **enforced inside the buildspec**, not by IAM.
- **CodeBuild service roles** are least privilege: `shop-pr` has no ECR push and no deploy rights.
  `shop-merge` can push to (and re-tag in) the two repositories only. `shop-deploy` and `shop-promote`
  have read-only ECR access. `shop-deploy` can create deployments only for
  `shop/staging-*` and `shop/eph-pr-*` deployment groups and pass only `shop-staging-*` /
  `shop-eph-pr-*` task roles; `shop-promote` only for `shop/prod-*`. ECS task and execution role names
  follow `shop-<env>-<service>-task|exec` to make this scoping possible.
- **CDK deploys** from `infra-deploy-env` / `infra-deploy-prod` go through the CDK bootstrap roles;
  the CloudFormation execution role created by `cdk bootstrap` has broad permissions by default. Code
  that reaches the merge queue can therefore change any stack. `infra-checks` runs pull-request code,
  so it can only assume the read-only lookup role. `cdk diff` reads the deployed template with the
  lookup role. Its change-set preview needs the deploy role, so the CLI falls back to a template diff
  (default `--method=auto`).
- **cdk-nag** `AwsSolutionsChecks` runs on every synth and in the tests. Acknowledged findings, each
  with a reason in `lib/nag-suppressions.ts`:

  | Rule | Where | Reason |
  |---|---|---|
  | ELB2 | ALB | Access logs deferred for this internal sandbox ALB |
  | S1 | Artifact bucket | Holds CI reports only; no access-log bucket |
  | CB4 | CodeBuild projects | AWS managed key is sufficient |
  | IAM5 | CodeBuild projects, GitHub roles | Wildcards limited to app-owned name prefixes and actions without resource-level permissions; pinned by `test/iam-wildcards.test.ts` |
  | IAM5 `Resource::*` | Task execution roles | `ecr:GetAuthorizationToken` has no resource-level permissions |
  | ECS2 | Task definitions | Environment variables are non-secret configuration |
  | IAM4 `AWSCodeDeployRoleForECS` | Deployment group roles | AWS managed policy for CodeDeploy ECS |
  | L1, IAM4 `AWSLambdaBasicExecutionRole` | Lease-seed custom resource provider | Runtime and role are managed by the CDK `AwsCustomResource` provider; the policy only allows log writes |

## Open items

- **GitHub source credentials.** CodeBuild projects with a GitHub source may need account-level source
  credentials (`aws codebuild import-source-credentials`) even for public repositories. Verify during
  bootstrap and record the outcome here.
- **OIDC subject for merge-queue runs.** The `gh-readonly-queue/main/*` ref pattern needs to be
  confirmed against a real `merge_group` run.
- **Container settings changes.** See "Task definitions and CloudFormation" above. ECS-native
  blue/green deployments (deployment controller `ECS`) may avoid the limitation, but they would replace
  CodeDeploy and have not been evaluated here.
- **Preview images.** `shop-pr` does not push images, so a preview env needs an image source (for
  example a separate push to a preview tag). Decide before enabling preview envs.
- **ALB quotas.** Each env adds 4 listeners and 2 security group rules to the shared ALB. Check the
  listener-per-ALB and rules-per-security-group quotas before raising the ephemeral slot count.
- **Immutable ECR tags.** Tags are immutable, so pipelines must skip the push when an image for the
  same tree SHA already exists.
