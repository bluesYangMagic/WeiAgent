from __future__ import annotations

from pathlib import Path

import pytest

from app.core.config import Settings


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    """Isolated sidecar settings: temp data dir, no real ffmpeg, test master key."""
    return Settings(
        data_dir=tmp_path,
        master_key="test-master-key",
        token="test-token",
        ffmpeg_path=str(tmp_path / "missing-ffmpeg"),
    )
