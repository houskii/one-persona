"""Structured error hierarchy for one-persona."""

from __future__ import annotations

from typing import Optional


class OnePersonaError(Exception):
    code: str = "internal_error"

    def __init__(self, message: str, *, code: Optional[str] = None):
        super().__init__(message)
        if code:
            self.code = code


class PluginError(OnePersonaError):
    code = "plugin_error"


class PolicyDeniedError(OnePersonaError):
    code = "policy_denied"


class ApprovalRequiredError(OnePersonaError):
    code = "approval_required"

    def __init__(self, message: str, *, approval_id: str):
        super().__init__(message, code="approval_required")
        self.approval_id = approval_id
