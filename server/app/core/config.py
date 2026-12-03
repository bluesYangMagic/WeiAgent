"""侧车配置。

所有字段均可通过 `WEIAGENT_` 前缀的环境变量覆盖（如 `WEIAGENT_PORT`）。
其中 `token` 与 `master_key` 由主进程在启动侧车时注入，绝不写入日志：
- `token`：本次进程生命周期的 Bearer Token，用于校验主进程请求；
- `master_key`：加密供应商密钥的主密钥，使用 `repr=False` 避免被日志打印。
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


# 使用 Pydantic Settings 读取环境变量；extra="ignore" 允许注入无关变量。
class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="WEIAGENT_", extra="ignore")

    # 仅监听回环地址；如需改动必须同时调整主进程的访问策略。
    host: str = "127.0.0.1"
    port: int = 8000
    # 一次性 Bearer Token，由主进程生成并通过环境变量传入。
    token: str = ""
    # 主密钥：用于加密保存供应商密钥，repr=False 防止意外打印。
    master_key: str = Field(default="", repr=False)
    # 侧车数据目录（数据库与上传文件都放在这里）。
    data_dir: Path = Path("data")
    # 可选的数据库路径覆盖；为空时使用 data_dir/sidecar.db。
    db_path: Path | None = None
    # 可选的 ffmpeg 可执行文件路径；为空时从 PATH 查找。
    ffmpeg_path: str | None = None
    # 日志级别（INFO/DEBUG/...），启动时传给 setup_logging。
    log_level: str = "INFO"
    # 侧车版本号，随 /health 返回，供主进程做兼容性检查。
    version: str = "0.1.0"

    def resolved_db_path(self) -> Path:
        """返回实际使用的数据库路径（优先显式配置）。"""
        return self.db_path or (self.data_dir / "sidecar.db")

    def uploads_dir(self) -> Path:
        """返回上传文件的存放目录。"""
        return self.data_dir / "uploads"

    def ensure_dirs(self) -> None:
        """确保数据目录、上传目录与数据库父目录存在（幂等）。"""
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.uploads_dir().mkdir(parents=True, exist_ok=True)
        self.resolved_db_path().parent.mkdir(parents=True, exist_ok=True)


@lru_cache
def get_settings() -> Settings:
    """返回进程内单例配置；环境变量在首次调用时读取。"""
    return Settings()
