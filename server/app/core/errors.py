"""业务异常定义。

`ProviderError` 会被异常处理器转换为统一的 JSON 错误响应：
`code` 供前端判断错误类型，`retryable` 决定是否展示“重试”按钮，
`status` 是返回给主进程的 HTTP 状态码。异常文案中不得包含密钥。
"""

from __future__ import annotations


class ProviderError(RuntimeError):
    """供应商调用失败的基类。

    Args:
        code: 机器可读的错误码（如 `missing_api_key`）。
        message: 面向用户的中文说明。
        retryable: 是否值得重试（网络抖动/限流为真，配置错误为假）。
        status: 返回给调用方的 HTTP 状态码。
    """

    def __init__(self, code: str, message: str, *, retryable: bool = False, status: int = 400):
        """保存错误码、用户文案与响应元数据。"""
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.status = status


class CapabilityNotSupportedError(ProviderError):
    """模型明确不支持某类输入（如向纯文本模型发送图片）。"""

    def __init__(self, capability: str, detail: str | None = None):
        """记录缺失的能力名称；未给详情时生成默认中文提示。"""
        message = detail or f"当前模型不支持 {capability} 输入"
        super().__init__("capability_not_supported", message, retryable=False, status=400)
        # 记录缺失的能力，便于调用方做针对性提示或模型推荐。
        self.capability = capability


class MissingApiKeyError(ProviderError):
    """供应商尚未配置（缺少密钥或端点）。"""

    def __init__(self, provider_id: str):
        """用供应商 ID 生成可操作的配置提示。"""
        super().__init__(
            "missing_api_key",
            f"供应商 {provider_id} 尚未完成配置，请先在供应商页填写地址或密钥",
            retryable=False,
            status=400,
        )
