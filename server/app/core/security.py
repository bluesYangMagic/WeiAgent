"""供应商密钥的加解密。

明文密钥只存在于内存：主进程传入主密钥后，侧车用 SHA-256 派生
Fernet 密钥并加密入库。数据库只保存密文与不可逆派生参数，
同一主密钥才能解密；主密钥变更后旧密文会明确报错而不是静默失败。
"""

from __future__ import annotations

import base64
import hashlib

from cryptography.fernet import Fernet, InvalidToken


class KeyVaultError(RuntimeError):
    """密钥存取失败（主密钥缺失或已变更）。"""


def _derive_fernet_key(master_key: str) -> bytes:
    """从主进程提供的主密钥派生稳定的 32 字节 Fernet 密钥。"""
    if not master_key:
        raise KeyVaultError("未配置主密钥，无法存取供应商密钥")
    digest = hashlib.sha256(master_key.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest)


def encrypt_api_key(plain: str, master_key: str) -> bytes:
    """加密供应商 API Key，返回可直接存入数据库的密文。"""
    return Fernet(_derive_fernet_key(master_key)).encrypt(plain.encode("utf-8"))


def decrypt_api_key(cipher: bytes, master_key: str) -> str:
    """解密密文；主密钥不匹配时抛出 `KeyVaultError`。"""
    try:
        return Fernet(_derive_fernet_key(master_key)).decrypt(cipher).decode("utf-8")
    except InvalidToken as exc:
        raise KeyVaultError("供应商密钥无法解密：主密钥已变更，请重新录入 Key") from exc
