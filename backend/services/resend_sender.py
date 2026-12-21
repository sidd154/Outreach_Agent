from dataclasses import dataclass
import logging
import asyncio
import uuid
import httpx
from backend.models.workspace import Workspace
from backend.config import settings

RESEND_API_URL = "https://api.resend.com"

logger = logging.getLogger(__name__)

@dataclass
class SendResult:
    success: bool
    email_id: str | None = None
    error: str | None = None
    message_id: str | None = None

def _encrypt(value: str) -> str:
    from cryptography.fernet import Fernet
    if not settings.encryption_key:
        return value
    return Fernet(settings.encryption_key.encode()).encrypt(
        value.encode()
    ).decode()

def _decrypt(value: str) -> str:
    from cryptography.fernet import Fernet
    if not settings.encryption_key:
        return value
    return Fernet(settings.encryption_key.encode()).decrypt(
        value.encode()
    ).decode()

def _split_addresses(value: str | None) -> list[str]:
    if not value:
        return []
    return [part.strip() for part in value.split(",") if part.strip()]


def _inject_tracking_pixel(html_body: str, email_id) -> str:
    pixel_url = f"{settings.backend_url}/api/track/open/{email_id}"
    pixel_tag = (
        f'<img src="{pixel_url}" width="1" height="1" '
        'style="display:none !important; width:1px; height:1px; border:0;" alt="" />'
    )
    if "</body>" in html_body:
        return html_body.replace("</body>", f"{pixel_tag}</body>")
    return f"{html_body}{pixel_tag}"


def _text_to_html(text: str) -> str:
    escaped = (text
      .replace("&", "&amp;")
      .replace("<", "&lt;")
      .replace(">", "&gt;"))
    lines = escaped.split("\n")
    html_lines = []
    for line in lines:
        if line.strip():
            html_lines.append(f"<p>{line}</p>")
        else:
            html_lines.append("<br/>")
    body_content = "".join(html_lines)
    return f"""<!DOCTYPE html>
<html><body style="font-family:Arial,sans-serif;font-size:14px;
line-height:1.6;color:#333;max-width:600px;margin:0 auto;
padding:20px 24px">{body_content}</body></html>"""

class ResendEmailSender:
    def __init__(self, workspace: Workspace):
        self.workspace = workspace

    def _get_api_key(self) -> str | None:
        if self.workspace.resend_api_key_encrypted:
            return _decrypt(self.workspace.resend_api_key_encrypted)
        # Fallback to global config
        return settings.resend_api_key or None

    async def send_email(
        self,
        to_address: str,
        subject: str,
        body_text: str,
        **kwargs
    ) -> SendResult:
        api_key = self._get_api_key()
        if not api_key:
            return SendResult(
                success=False,
                error="Resend API key is not configured. Add one in Settings.",
            )

        from_email = self.workspace.resend_from_email or settings.default_from_email
        from_name = (
            self.workspace.resend_from_name
            or self.workspace.name
            or settings.default_from_name
            or ""
        )

        html_body = _text_to_html(body_text)
        email_id = kwargs.get("email_id")
        if email_id:
            html_body = _inject_tracking_pixel(html_body, email_id)

        payload = {
            "from": f"{from_name} <{from_email}>" if from_name else from_email,
            "to": _split_addresses(to_address),
            "subject": subject,
            "text": body_text,
            "html": html_body,
        }
        cc_address = kwargs.get("cc")
        if cc_address:
            payload["cc"] = _split_addresses(cc_address)
        headers = kwargs.get("headers")
        if headers:
            payload["headers"] = headers

        try:
            async with httpx.AsyncClient(timeout=20) as client:
                response = await client.post(
                    f"{RESEND_API_URL}/emails",
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Content-Type": "application/json",
                    },
                    json=payload,
                )
            data = response.json() if response.content else {}
            if response.status_code in (200, 201) and data.get("id"):
                return SendResult(success=True, email_id=data["id"])
            message = (
                data.get("message")
                or data.get("error")
                or f"Resend returned {response.status_code}"
            )
            logger.error(f"Resend error sending to {to_address}: {message}")
            return SendResult(success=False, error=message)
        except Exception as e:
            logger.error(f"Resend request failed for {to_address}: {e}")
            return SendResult(success=False, error=str(e))


async def validate_resend_key(api_key: str) -> tuple[bool, str]:
    if not api_key:
        return False, "API key is empty"
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.get(
                f"{RESEND_API_URL}/domains",
                headers={"Authorization": f"Bearer {api_key}"},
            )
        if response.status_code in (200, 201):
            return True, "API key verified"
        detail = ""
        try:
            body = response.json()
            detail = body.get("message") or body.get("error") or ""
        except Exception:
            detail = ""
        if response.status_code in (400, 401, 403):
            return False, detail or "Invalid Resend API key"
        return False, detail or f"Resend returned HTTP {response.status_code}"
    except Exception as e:
        return False, f"Could not reach Resend: {e}"


async def verify_resend_key(api_key: str) -> bool:
    valid, _ = await validate_resend_key(api_key)
    return valid

async def send_reply_via_resend(workspace: Workspace, reply, subject: str, body: str) -> bool:
    sender = ResendEmailSender(workspace)
    headers = {
        "In-Reply-To": reply.source_message_id,
        "References": reply.source_thread_id or reply.source_message_id
    }
    result = await sender.send_email(
        to_address=reply.from_email,
        subject=subject,
        body_text=body,
        headers=headers
    )
    return result.success
