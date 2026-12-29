"""pytest fixtures. Enable in a repo's conftest.py:

    pytest_plugins = ["stack_fixtures.pytest_plugin"]

Containers start only when a test requests `stack` or `stack_env`, once per session.
Without a Docker daemon the tests are skipped locally and fail under CI (CI=true),
so a missing daemon on a runner can never pass silently.
"""

from __future__ import annotations

import os
from collections.abc import Iterator

import pytest

from .containers import Stack, start_stack


def _docker_available() -> bool:
    import docker
    from docker.errors import DockerException

    try:
        docker.from_env().ping()
    except (DockerException, OSError):
        return False
    return True


@pytest.fixture(scope="session")
def stack() -> Iterator[Stack]:
    if not _docker_available():
        msg = "Docker daemon not reachable; testcontainers cannot start"
        if os.environ.get("CI"):
            pytest.fail(msg)
        pytest.skip(msg)
    with start_stack() as s:
        yield s


@pytest.fixture(scope="session")
def stack_env(stack: Stack) -> Iterator[Stack]:
    """Like `stack`, and also exports DATABASE_URL, REDIS_URL, S3_* for the session."""
    with pytest.MonkeyPatch.context() as mp:
        for key, value in stack.env().items():
            mp.setenv(key, value)
        yield stack
