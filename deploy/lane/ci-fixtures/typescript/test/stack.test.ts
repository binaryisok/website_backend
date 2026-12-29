// Self-test: proves each service is reachable with the env the global setup exports.
import { createConnection } from "node:net";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { signedS3Fetch } from "../src/stack";

function redisPing(url: string): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: hostname, port: Number(port) }, () => sock.write("PING\r\n"));
    sock.once("data", (d) => {
      sock.end();
      resolve(d.toString().trim());
    });
    sock.once("error", reject);
  });
}

describe("stack fixture", () => {
  it("exports every variable", () => {
    for (const k of ["DATABASE_URL", "REDIS_URL", "S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"]) {
      expect(process.env[k], k).toBeTruthy();
    }
  });

  it("postgres has pgvector enabled", async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      const { rows } = await client.query("SELECT '[1,2,3]'::vector <-> '[1,2,4]'::vector AS d");
      expect(rows[0].d).toBe(1);
    } finally {
      await client.end();
    }
  });

  it("redis answers PING", async () => {
    expect(await redisPing(process.env.REDIS_URL!)).toBe("+PONG");
  });

  it("minio bucket exists and credentials are checked", async () => {
    const creds = {
      endpoint: process.env.S3_ENDPOINT!,
      accessKey: process.env.S3_ACCESS_KEY_ID!,
      secretKey: process.env.S3_SECRET_ACCESS_KEY!,
      region: process.env.S3_REGION!,
    };
    expect((await signedS3Fetch("HEAD", `/${process.env.S3_BUCKET}`, creds)).status).toBe(200);
    expect((await signedS3Fetch("HEAD", "/no-such-bucket", creds)).status).toBe(404);
    expect((await signedS3Fetch("HEAD", `/${process.env.S3_BUCKET}`, { ...creds, secretKey: "wrong" })).status).toBe(403);
  });
});
