/**
 * Throwaway Postgres (pgvector), Redis and MinIO for integration tests.
 *
 * Every run gets fresh containers on random host ports and random credentials, so
 * nothing here is a secret. Images can be overridden to match the compose file:
 *   STACK_POSTGRES_IMAGE, STACK_REDIS_IMAGE, STACK_MINIO_IMAGE
 *
 * Mirrors fixtures/python/src/stack_fixtures/containers.py; keep the two in step.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";

const POSTGRES_IMAGE = process.env.STACK_POSTGRES_IMAGE ?? "pgvector/pgvector:pg16";
const REDIS_IMAGE = process.env.STACK_REDIS_IMAGE ?? "redis:7-alpine";
// minio/minio is no longer published on Docker Hub; Chainguard's build is pinned by
// digest so a moving `latest` tag cannot turn CI red overnight.
const MINIO_IMAGE =
  process.env.STACK_MINIO_IMAGE ??
  "cgr.dev/chainguard/minio@sha256:e8f093ed06f689c29bc6eb714971b0ccbf9134b564a8dea129df3d7acfad55ab";

export interface StackOptions {
  postgres?: boolean;
  redis?: boolean;
  minio?: boolean;
  bucket?: string;
}

export interface Stack {
  postgresUrl?: string;
  redisUrl?: string;
  s3Endpoint?: string;
  s3AccessKey?: string;
  s3SecretKey?: string;
  s3Bucket?: string;
  s3Region: string;
  /** Connection settings as environment variables for the app under test. */
  env(): Record<string, string>;
  stop(): Promise<void>;
}

const hex = (n: number) => randomBytes(n).toString("hex");

async function startPostgres(): Promise<StartedPostgreSqlContainer> {
  const pg = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withDatabase("test")
    .withUsername("test")
    .withPassword(hex(12))
    .start();
  // pgvector images ship the extension but do not enable it.
  const res = await pg.exec([
    "psql", "-U", "test", "-d", "test", "-v", "ON_ERROR_STOP=1",
    "-c", "CREATE EXTENSION IF NOT EXISTS vector",
  ]);
  if (res.exitCode !== 0) {
    await pg.stop();
    throw new Error(`enabling pgvector failed: ${res.output}`);
  }
  return pg;
}

async function startMinio(accessKey: string, secretKey: string): Promise<StartedTestContainer> {
  return new GenericContainer(MINIO_IMAGE)
    .withEnvironment({ MINIO_ROOT_USER: accessKey, MINIO_ROOT_PASSWORD: secretKey })
    // The Chainguard image runs as a non-root user that cannot write /data.
    .withCommand(["server", "/tmp/minio-data"])
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp("/minio/health/ready", 9000).forStatusCode(200))
    .start();
}

export interface S3Credentials {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  region: string;
}

/**
 * Minimal SigV4-signed, empty-body S3 request (path-style). Enough to create or probe
 * buckets without pulling an S3 SDK into every repo that adopts this helper.
 */
export async function signedS3Fetch(method: string, path: string, c: S3Credentials): Promise<Response> {
  const url = new URL(path, c.endpoint);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = createHash("sha256").update("").digest("hex");
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [
    method, url.pathname, "",
    `host:${url.host}`, `x-amz-content-sha256:${payloadHash}`, `x-amz-date:${amzDate}`, "",
    signedHeaders, payloadHash,
  ].join("\n");
  const scope = `${day}/${c.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  let key: Buffer = Buffer.from(`AWS4${c.secretKey}`);
  for (const part of [day, c.region, "s3", "aws4_request"]) key = createHmac("sha256", key).update(part).digest();
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return fetch(url, {
    method,
    headers: {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${c.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  });
}

export async function startStack(opts: StackOptions = {}): Promise<Stack> {
  const { postgres = true, redis = true, minio = true, bucket = "test-bucket" } = opts;
  const region = "us-east-1";
  const accessKey = `test${hex(4)}`;
  const secretKey = hex(16);

  const results = await Promise.allSettled([
    postgres ? startPostgres() : Promise.resolve(undefined),
    redis ? new RedisContainer(REDIS_IMAGE).start() : Promise.resolve(undefined),
    minio ? startMinio(accessKey, secretKey) : Promise.resolve(undefined),
  ]);
  const started = results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []));
  const stopAll = async () => {
    await Promise.allSettled(started.map((c) => c.stop()));
  };
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) {
    await stopAll();
    throw failed.reason;
  }

  const [pg, rd, mn] = results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as [
    StartedPostgreSqlContainer | undefined,
    StartedRedisContainer | undefined,
    StartedTestContainer | undefined,
  ];

  const s3Endpoint = mn ? `http://${mn.getHost()}:${mn.getMappedPort(9000)}` : undefined;
  if (s3Endpoint) {
    try {
      const creds = { endpoint: s3Endpoint, accessKey, secretKey, region };
      const res = await signedS3Fetch("PUT", `/${bucket}`, creds);
      if (!res.ok) throw new Error(`CreateBucket ${bucket} failed: ${res.status} ${await res.text()}`);
    } catch (err) {
      await stopAll();
      throw err;
    }
  }

  const stack: Stack = {
    postgresUrl: pg?.getConnectionUri(),
    redisUrl: rd ? `${rd.getConnectionUrl()}/0` : undefined,
    s3Endpoint,
    s3AccessKey: mn ? accessKey : undefined,
    s3SecretKey: mn ? secretKey : undefined,
    s3Bucket: mn ? bucket : undefined,
    s3Region: region,
    env() {
      const pairs: Record<string, string | undefined> = {
        DATABASE_URL: stack.postgresUrl,
        REDIS_URL: stack.redisUrl,
        S3_ENDPOINT: stack.s3Endpoint,
        S3_ACCESS_KEY_ID: stack.s3AccessKey,
        S3_SECRET_ACCESS_KEY: stack.s3SecretKey,
        S3_BUCKET: stack.s3Bucket,
        S3_REGION: stack.s3Endpoint ? region : undefined,
        S3_FORCE_PATH_STYLE: stack.s3Endpoint ? "true" : undefined,
      };
      return Object.fromEntries(Object.entries(pairs).filter((e): e is [string, string] => e[1] !== undefined));
    },
    stop: stopAll,
  };
  return stack;
}
