#!/bin/bash
# Runs the whole test suite with DynamoDB Local as a Java process.
set -euo pipefail

# The archive of the version that compose.yaml and ci.yaml use, 3.3.2: AWS names it by its date.
archive_url=https://d1ni2b6xgvw0s0.cloudfront.net/v2.x/dynamodb_local_2026-10-14.tar.gz
archive_sha256=7a94eb65f81aee270738751a4e5e3e6a7ad02a5d25194f55b83e08ec2ba6342b
port=8000

folder="$(mktemp -d)"
trap 'kill "${database_pid:-}" 2>/dev/null || true; rm -rf "$folder"' EXIT

curl --fail --silent --show-error --retry 3 --output "$folder/dynamodb.tar.gz" "$archive_url"
echo "$archive_sha256  $folder/dynamodb.tar.gz" | sha256sum --check --quiet
tar -xzf "$folder/dynamodb.tar.gz" -C "$folder"

java -Djava.library.path="$folder/DynamoDBLocal_lib" -jar "$folder/DynamoDBLocal.jar" \
  -inMemory -sharedDb -disableTelemetry -port "$port" &
database_pid=$!
# It answers a request without a signature with an error, which is enough here.
curl --silent --output /dev/null --retry 30 --retry-delay 1 --retry-connrefused "http://127.0.0.1:$port"

DYNAMODB_ENDPOINT="http://127.0.0.1:$port" pnpm test
