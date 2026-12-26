#!/usr/bin/env bash
set -euo pipefail

readonly STACK_NAME="${STACK_NAME:-machine-access-broker}"
readonly REPOSITORY_NAME="${REPOSITORY_NAME:-machine-access-broker}"
readonly BROKER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

for name in AWS_REGION VPC_ID VPC_CIDR PUBLIC_SUBNET_IDS BROKER_SECURITY_GROUP_ID EDGE_HOST CERTIFICATE_ARN \
  PLATFORM_ORIGIN CONSOLE_MACHINE_URL EDGE_CREDENTIAL_SECRET_ARN; do
  if [[ -z "${!name:-}" ]]; then
    echo "converge-refused: ${name}-required" >&2
    exit 64
  fi
done

account="$(aws sts get-caller-identity --query Account --output text)"
registry="${account}.dkr.ecr.${AWS_REGION}.amazonaws.com"
aws ecr describe-repositories --region "$AWS_REGION" --repository-names "$REPOSITORY_NAME" >/dev/null 2>&1 \
  || aws ecr create-repository --region "$AWS_REGION" --repository-name "$REPOSITORY_NAME" \
    --image-scanning-configuration scanOnPush=true >/dev/null

tag="$(git -C "$BROKER_DIR" rev-parse --short=12 HEAD)"
image="${registry}/${REPOSITORY_NAME}:${tag}"
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$registry" >/dev/null
docker build --platform linux/amd64 -t "$image" "$BROKER_DIR"
docker push "$image"

aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --template-file "$BROKER_DIR/deploy/edge.cfn.yaml" \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides \
    "VpcId=$VPC_ID" \
    "VpcCidr=$VPC_CIDR" \
    "PublicSubnetIds=$PUBLIC_SUBNET_IDS" \
    "BrokerSecurityGroupId=$BROKER_SECURITY_GROUP_ID" \
    "EdgeHost=$EDGE_HOST" \
    "CertificateArn=$CERTIFICATE_ARN" \
    "ImageUri=$image" \
    "PlatformOrigin=$PLATFORM_ORIGIN" \
    "ConsoleMachineUrl=$CONSOLE_MACHINE_URL" \
    "EdgeCredentialSecretArn=$EDGE_CREDENTIAL_SECRET_ARN"

aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$STACK_NAME" \
  --query 'Stacks[0].Outputs' --output table
