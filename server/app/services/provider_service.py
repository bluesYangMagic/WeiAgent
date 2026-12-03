"""供应商列表、模型拉取与连接测试。

设计要点：
- 模型列表与能力是「派生数据」：每次读取都重新推断能力并叠加用户覆盖，
  因此推断规则升级后无需迁移数据库；
- 连接测试优先走 /models；端点没有该接口时退化为一次最小对话探测，
  这样自建网关也能通过验证。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from datetime import UTC, datetime

from sqlalchemy.orm import Session

from app.core.errors import ProviderError
from app.providers.factory import LLMFactory
from app.providers.model_ranking import sort_models
from app.providers.registry import PROVIDERS, get_meta, infer_capabilities
from app.schemas.chat import ChatMessage, ChatRequest
from app.schemas.provider import ModelInfo, ProviderInfo, ProviderTestResult
from app.schemas.stream import ErrorEvent
from app.services.capability_service import CapabilityService
from app.services.key_service import KeyService

# 拉取 /models 的超时：端点无该接口时通常很快报错，20 秒足够。
_MODELS_TIMEOUT_SECONDS = 20.0
# 最小对话探测的超时：生成第一个事件即可证明端点可用。
_PROBE_TIMEOUT_SECONDS = 30.0
# 空密钥被拒绝时的提示：比供应商原始报错更可操作。
_EMPTY_KEY_AUTH_MESSAGE = "端点要求鉴权，请填写 API Key（当前为空）"


def _describe_error(error: ProviderError, api_key: str) -> str:
    """把供应商错误转成面向用户的说明。

    空密钥导致的鉴权失败替换为明确提示，其余保持原错误信息。
    """
    if not api_key and error.code == "invalid_api_key":
        return _EMPTY_KEY_AUTH_MESSAGE
    return error.message


def _models_from_json(
    raw: str | None,
    provider_id: str,
    overrides: dict[str, list[str]] | None = None,
) -> list[ModelInfo]:
    """把缓存的模型 JSON 还原为模型信息，并重新计算能力。

    单条数据损坏时跳过该条，不影响整个列表。
    """
    if not raw:
        return []
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return []
    models: list[ModelInfo] = []
    overrides = overrides or {}
    for item in payload if isinstance(payload, list) else []:
        try:
            model = ModelInfo.model_validate(item)
        except ValueError:
            continue
        # 能力是本地推导结果而非远端数据：每次读取都重算，
        # 这样缓存列表也能应用新的推断规则，无需迁移数据库。
        override = overrides.get(model.id)
        capabilities = override or infer_capabilities(provider_id, model.id)
        models.append(
            model.model_copy(
                update={
                    "capabilities": capabilities,
                    "capabilities_overridden": override is not None,
                }
            )
        )
    # 界面按此顺序展示；聊天模型在前，生成/嵌入模型在后。
    return sort_models(models)


class ProviderService:
    """供应商信息的组装、模型拉取与连接测试。"""

    def __init__(
        self, key_service: KeyService, capability_service: CapabilityService | None = None
    ) -> None:
        """注入依赖；能力服务缺省时使用无状态实现。"""
        self.key_service = key_service
        self.capability_service = capability_service or CapabilityService()

    def build_infos(self, session: Session) -> list[ProviderInfo]:
        """汇总注册表中的全部供应商与本地配置，生成界面所需的列表。

        注册表是「有哪些供应商」的唯一来源；数据库只提供已配置状态。
        """
        records = {record.provider_id: record for record in self.key_service.all_records(session)}
        infos: list[ProviderInfo] = []
        for meta in PROVIDERS.values():
            record = records.get(meta.id)
            infos.append(
                ProviderInfo(
                    id=meta.id,
                    label=meta.label,
                    adapter=meta.adapter,
                    default_base_url=meta.default_base_url,
                    base_url=record.base_url if record else None,
                    requires_key=meta.requires_key,
                    has_key=record is not None or not meta.requires_key,
                    models=_models_from_json(
                        record.models_json if record else None,
                        meta.id,
                        self.capability_service.overrides_for(session, meta.id),
                    ),
                    last_validated_at=record.last_validated_at if record else None,
                )
            )
        return infos

    async def fetch_models(
        self,
        provider_id: str,
        *,
        api_key: str,
        base_url: str | None,
        proxy: str | None,
    ) -> list[ModelInfo]:
        """用给定凭据临时拉取模型列表（不落库）。

        调用方负责传入明文密钥；适配器只在本次请求内持有它。
        """
        try:
            meta = get_meta(provider_id)
        except KeyError as exc:
            raise ProviderError(
                "unknown_provider", f"未知供应商：{provider_id}", status=400
            ) from exc
        provider = LLMFactory.get_provider(
            provider_id,
            api_key=api_key,
            base_url=base_url or meta.default_base_url,
            model="",
            proxy=proxy,
        )
        return sort_models(await provider.list_models())

    async def test_connection(
        self,
        provider_id: str,
        *,
        api_key: str | None,
        base_url: str | None,
        proxy: str | None,
        model: str | None = None,
    ) -> ProviderTestResult:
        """验证一组凭据是否可用，返回面向用户的结果（不抛异常）。

        顺序：先试 /models 列表；失败或为空时，若用户给了模型 ID，
        就发一条最小对话确认；只有模型 ID 也能证明端点可用。
        """
        try:
            meta = get_meta(provider_id)
        except KeyError:
            return ProviderTestResult(ok=False, message=f"未知供应商：{provider_id}")

        candidate = (api_key or "").strip()
        requested_model = (model or "").strip() or None
        resolved_base = base_url or meta.default_base_url

        # 第一优先级：/models。失败不立即返回，留给后续探测兜底。
        models: list[ModelInfo] | None = None
        models_error: str | None = None
        try:
            async with asyncio.timeout(_MODELS_TIMEOUT_SECONDS):
                models = await self.fetch_models(
                    provider_id,
                    api_key=candidate,
                    base_url=resolved_base,
                    proxy=proxy,
                )
        except TimeoutError:
            models_error = "获取模型列表超时（/models 不可用）"
        except ProviderError as exc:
            if exc.code == "invalid_base_url":
                return ProviderTestResult(ok=False, message=exc.message)
            models_error = _describe_error(exc, candidate)

        # /models 成功：已有列表即可确认连接，模型 ID 只用于额外校验。
        if models is not None:
            if not models and requested_model is None:
                return ProviderTestResult(
                    ok=False, message="端点未返回任何模型，请填写模型 ID 后重试"
                )
            # 用户指定了模型但列表里没有：生成类模型不参与对话，
            # 按能力推断直接放行；其余模型用最小对话再确认一次。
            if requested_model is not None and not any(
                item.id == requested_model for item in models
            ):
                inferred = infer_capabilities(provider_id, requested_model)
                if "image-gen" in inferred or "video-gen" in inferred:
                    return ProviderTestResult(
                        ok=True,
                        message=(
                            f"已识别 {requested_model} 为生成模型；"
                            "保存后可直接用于图片/视频生成"
                        ),
                        models=models,
                    )
                try:
                    await self._probe_model(
                        provider_id,
                        api_key=candidate,
                        base_url=resolved_base,
                        model=requested_model,
                        proxy=proxy,
                    )
                except ProviderError as exc:
                    return ProviderTestResult(
                        ok=False,
                        message=f"模型 {requested_model} 验证失败：{_describe_error(exc, candidate)}",
                        models=models,
                    )
                return ProviderTestResult(
                    ok=True,
                    message=f"连接成功；模型 {requested_model} 未出现在列表中，已用最小对话验证",
                    models=models,
                )
            message = f"连接成功，发现 {len(models)} 个可用模型" if models else "连接成功"
            return ProviderTestResult(ok=True, message=message, models=models)

        # /models 不可用：用户提供了模型 ID 时才发最小对话探测。
        # 没提供模型时，缺密钥才是首先需要解决的问题，
        # 因此先提示填密钥，而不是要求填模型 ID。
        if requested_model is None:
            if not candidate and models_error == _EMPTY_KEY_AUTH_MESSAGE:
                return ProviderTestResult(ok=False, message=_EMPTY_KEY_AUTH_MESSAGE)
            return ProviderTestResult(
                ok=False,
                message=(
                    f"{models_error}；请填写模型 ID 后重试，"
                    "填写后将直接发送一条最小对话验证连接"
                ),
            )
        try:
            await self._probe_model(
                provider_id,
                api_key=candidate,
                base_url=resolved_base,
                model=requested_model,
                proxy=proxy,
            )
        except ProviderError as exc:
            return ProviderTestResult(
                ok=False,
                message=(
                    f"{models_error}；模型 {requested_model} 验证失败："
                    f"{_describe_error(exc, candidate)}"
                ),
            )
        return ProviderTestResult(
            ok=True,
            message=f"该端点未提供 /models 列表，已用模型 {requested_model} 验证连接",
            models=None,
        )

    async def _probe_model(
        self,
        provider_id: str,
        *,
        api_key: str,
        base_url: str | None,
        model: str,
        proxy: str | None,
    ) -> None:
        """发送一条最小对话，验证端点与模型是否都可用。

        不传 temperature/max_tokens：部分 OpenAI 推理模型会拒绝 `max_tokens`；
        收到第一个流式事件即可证明连接成立，随即关闭流，节省用量。
        """
        provider = LLMFactory.get_provider(
            provider_id,
            api_key=api_key,
            base_url=base_url,
            model=model,
            proxy=proxy,
        )
        request = ChatRequest(
            conversation_id="probe",
            provider_id=provider_id,
            model=model,
            messages=[ChatMessage(role="user", content="hi")],
        )
        stream = provider.chat(request, {})
        try:
            async with asyncio.timeout(_PROBE_TIMEOUT_SECONDS):
                event = await anext(stream)
        except StopAsyncIteration:
            return
        except TimeoutError as exc:
            raise ProviderError(
                "probe_timeout", "模型验证超时，请检查端点响应速度", retryable=True
            ) from exc
        finally:
            # 无论成功与否都关闭上游流，避免泄漏连接。
            with contextlib.suppress(Exception):
                await stream.aclose()

        if isinstance(event, ErrorEvent):
            raise ProviderError(event.code, event.message, retryable=event.retryable)

    async def refresh_models(
        self,
        session: Session,
        provider_id: str,
        *,
        proxy: str | None,
    ) -> list[ModelInfo]:
        """用已保存的凭据刷新模型列表，写回缓存并返回带覆盖能力的结果。"""
        api_key, base_url = self.key_service.resolve_credentials(session, provider_id)
        models = await self.fetch_models(
            provider_id, api_key=api_key, base_url=base_url, proxy=proxy
        )
        self.key_service.save_models(
            session,
            provider_id,
            json.dumps([model.wire() for model in models], ensure_ascii=False),
        )
        self.key_service.mark_validated(session, provider_id)
        overrides = self.capability_service.overrides_for(session, provider_id)
        result: list[ModelInfo] = []
        for model in models:
            override = overrides.get(model.id)
            result.append(
                model.model_copy(
                    update={
                        "capabilities": override
                        or infer_capabilities(provider_id, model.id),
                        "capabilities_overridden": override is not None,
                    }
                )
            )
        return sort_models(result)

    async def save_validated_key(
        self,
        session: Session,
        provider_id: str,
        *,
        api_key: str,
        base_url: str | None,
        models: list[ModelInfo] | None,
    ) -> None:
        """保存已验证的凭据；若测试时拿到了模型列表，一并缓存。

        只有测试成功（调用方保证）才会走到这里，因此同时更新验证时间。
        """
        self.key_service.upsert(session, provider_id, api_key, base_url)
        if models is not None:
            self.key_service.save_models(
                session,
                provider_id,
                json.dumps([model.wire() for model in models], ensure_ascii=False),
            )
        self.key_service.mark_validated(session, provider_id, datetime.now(UTC))
