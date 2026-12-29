"""Self-test: proves each service is reachable with the URLs the helper hands out."""

import os

import psycopg
import redis
from minio import Minio

pytest_plugins = ["stack_fixtures.pytest_plugin"]


def test_postgres_has_pgvector(stack_env):
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        row = conn.execute("SELECT '[1,2,3]'::vector <-> '[1,2,4]'::vector").fetchone()
    assert row[0] == 1.0


def test_redis_roundtrip(stack_env):
    r = redis.Redis.from_url(os.environ["REDIS_URL"])
    r.set("k", "v")
    assert r.get("k") == b"v"


def test_minio_bucket_exists(stack_env):
    endpoint = os.environ["S3_ENDPOINT"].removeprefix("http://")
    client = Minio(
        endpoint,
        access_key=os.environ["S3_ACCESS_KEY_ID"],
        secret_key=os.environ["S3_SECRET_ACCESS_KEY"],
        secure=False,
    )
    assert client.bucket_exists(os.environ["S3_BUCKET"])
