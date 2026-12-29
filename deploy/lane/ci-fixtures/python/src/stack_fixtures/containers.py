"""Throwaway Postgres (pgvector), Redis and MinIO for integration tests.

Every run gets fresh containers on random host ports and random credentials, so
nothing here is a secret and nothing collides with a developer's local stack.
Images can be overridden with environment variables to match the compose file:

    STACK_POSTGRES_IMAGE  default pgvector/pgvector:pg16
    STACK_REDIS_IMAGE     default redis:7-alpine
    STACK_MINIO_IMAGE     default cgr.dev/chainguard/minio (digest-pinned)
"""

from __future__ import annotations

import os
import secrets
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass

POSTGRES_IMAGE = os.environ.get("STACK_POSTGRES_IMAGE", "pgvector/pgvector:pg16")
REDIS_IMAGE = os.environ.get("STACK_REDIS_IMAGE", "redis:7-alpine")
# minio/minio is no longer published on Docker Hub; Chainguard's build is pinned by
# digest so a moving `latest` tag cannot turn CI red overnight.
MINIO_IMAGE = os.environ.get(
    "STACK_MINIO_IMAGE",
    "cgr.dev/chainguard/minio@sha256:e8f093ed06f689c29bc6eb714971b0ccbf9134b564a8dea129df3d7acfad55ab",
)


@dataclass(frozen=True)
class Stack:
    postgres_url: str | None
    redis_url: str | None
    s3_endpoint: str | None
    s3_access_key: str | None
    s3_secret_key: str | None
    s3_bucket: str | None
    s3_region: str = "us-east-1"

    def env(self) -> dict[str, str]:
        """Connection settings as environment variables for the app under test."""
        pairs = {
            "DATABASE_URL": self.postgres_url,
            "REDIS_URL": self.redis_url,
            "S3_ENDPOINT": self.s3_endpoint,
            "S3_ACCESS_KEY_ID": self.s3_access_key,
            "S3_SECRET_ACCESS_KEY": self.s3_secret_key,
            "S3_BUCKET": self.s3_bucket,
            "S3_REGION": self.s3_region if self.s3_endpoint else None,
            "S3_FORCE_PATH_STYLE": "true" if self.s3_endpoint else None,
        }
        return {k: v for k, v in pairs.items() if v is not None}


def _start_postgres(es: ExitStack) -> str:
    try:  # testcontainers >= 4.14 moved modules under .community
        from testcontainers.community.postgres import PostgresContainer
    except ImportError:
        from testcontainers.postgres import PostgresContainer

    pg = PostgresContainer(
        POSTGRES_IMAGE,
        username="test",
        password=secrets.token_hex(12),
        dbname="test",
        driver=None,
    )
    es.enter_context(pg)
    # pgvector images ship the extension but do not enable it.
    code, out = pg.exec(
        [
            "psql",
            "-U",
            "test",
            "-d",
            "test",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            "CREATE EXTENSION IF NOT EXISTS vector",
        ]
    )
    if code != 0:
        raise RuntimeError(f"enabling pgvector failed: {out!r}")
    return pg.get_connection_url()


def _start_redis(es: ExitStack) -> str:
    try:  # testcontainers >= 4.14 moved modules under .community
        from testcontainers.community.redis import RedisContainer
    except ImportError:
        from testcontainers.redis import RedisContainer

    redis = es.enter_context(RedisContainer(REDIS_IMAGE))
    host = redis.get_container_host_ip()
    port = redis.get_exposed_port(6379)
    return f"redis://{host}:{port}/0"


def _start_minio(es: ExitStack, bucket: str) -> tuple[str, str, str]:
    try:  # testcontainers >= 4.14 moved modules under .community
        from testcontainers.community.minio import MinioContainer
    except ImportError:
        from testcontainers.minio import MinioContainer

    access_key = "test" + secrets.token_hex(4)
    secret_key = secrets.token_hex(16)
    minio = MinioContainer(MINIO_IMAGE, access_key=access_key, secret_key=secret_key)
    # The Chainguard image runs as a non-root user that cannot write /data.
    minio.with_command("server /tmp/minio-data")
    es.enter_context(minio)
    minio.get_client().make_bucket(bucket)
    cfg = minio.get_config()
    return f"http://{cfg['endpoint']}", access_key, secret_key


@contextmanager
def start_stack(
    *,
    postgres: bool = True,
    redis: bool = True,
    minio: bool = True,
    bucket: str = "test-bucket",
) -> Iterator[Stack]:
    """Start the requested services and stop them on exit.

    >>> with start_stack(redis=False) as s:
    ...     engine = create_engine(s.postgres_url)
    """
    with ExitStack() as es:
        pg_url = _start_postgres(es) if postgres else None
        redis_url = _start_redis(es) if redis else None
        s3 = _start_minio(es, bucket) if minio else (None, None, None)
        yield Stack(
            postgres_url=pg_url,
            redis_url=redis_url,
            s3_endpoint=s3[0],
            s3_access_key=s3[1],
            s3_secret_key=s3[2],
            s3_bucket=bucket if minio else None,
        )
