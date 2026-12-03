"""数据库连接与会话管理。

使用 SQLite（文件位于数据目录），引擎与会话工厂都是进程级单例。
`check_same_thread=False` 是必要的：FastAPI 的同步依赖会在不同线程中
执行，连接对象需要跨线程复用；实际并发写入由 SQLite 自身串行化。
"""

from __future__ import annotations

from collections.abc import Iterator
from functools import lru_cache

from sqlalchemy import create_engine
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import get_settings
from app.db.models import Base


@lru_cache
def get_engine() -> Engine:
    """创建并缓存数据库引擎（首次调用时确保目录存在）。"""
    settings = get_settings()
    settings.ensure_dirs()
    url = f"sqlite:///{settings.resolved_db_path()}"
    return create_engine(url, connect_args={"check_same_thread": False}, future=True)


@lru_cache
def get_session_factory() -> sessionmaker[Session]:
    """缓存会话工厂；`expire_on_commit=False` 便于提交后继续读取对象。"""
    return sessionmaker(bind=get_engine(), expire_on_commit=False, future=True)


def init_db() -> None:
    """按 ORM 模型创建缺失的表（幂等，不会修改已有表结构）。"""
    Base.metadata.create_all(get_engine())


def get_session() -> Iterator[Session]:
    """FastAPI 依赖：为每个请求提供独立会话并在结束后关闭。"""
    session = get_session_factory()()
    try:
        yield session
    finally:
        session.close()
