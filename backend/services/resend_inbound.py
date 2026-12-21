import base64
import hashlib
import hmac
import html as html_lib
import logging
import re
from datetime import datetime
from email.utils import parseaddr

import httpx
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.config import settings
from backend.models.lead import Lead
from backend.models.reply import ReplyEvent
from backend.models.workspace import Workspace
from backend.services.resend_sender import RESEND_API_URL, _decrypt

logger = logging.getLogger(__name__)

_TAG_RE = re.compile(r"<[^>]+>")


def verify_webhook_signature(raw_body: bytes, headers, secret: str) -> bool:
    """Verify a Svix-signed webhook (Resend uses Svix)."""
    if not secret:
        return False
    svix_id = headers.get("svix-id")
    svix_timestamp = headers.get("svix-timestamp")
    svix_signature = headers.get("svix-signature")
    if not (svix_id and svix_timestamp and svix_signature):
        return False

    key = secret[6:] if secret.startswith("whsec_") else secret
    try:
        key_bytes = base64.b64decode(key)
    except Exception:
        logger.error("RESEND_WEBHOOK_SECRET is not valid base64")
        return False

    signed_content = f"{svix_id}.{svix_timestamp}.".encode() + raw_body
    expected = base64.b64encode(
        hmac.new(key_bytes, signed_content, hashlib.sha256).digest()
    ).decode()

    for part in svix_signature.split():
        if "," not in part:
            continue
        version, signature = part.split(",", 1)
        if version == "v1" and hmac.compare_digest(signature, expected):
            return True
    return False


def _header(headers: dict | None, name: str) -> str | None:
    if not headers:
        return None
    wanted = name.lower()
    for key, value in headers.items():
        if str(key).lower() == wanted:
            return value
    return None


def _strip_html(value: str) -> str:
    text = _TAG_RE.sub(" ", value or "")
    text = html_lib.unescape(text)
    return re.sub(r"\s+\n", "\n", text).strip()


def _parse_datetime(value: str | None) -> datetime:
    if value:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            return parsed.replace(tzinfo=None)
        except Exception:
            pass
    return datetime.utcnow()


async def fetch_received_email(api_key: str, email_id: str) -> dict | None:
    try:
        async with httpx.AsyncClient(timeout=20) as client:
            response = await client.get(
                f"{RESEND_API_URL}/emails/receiving/{email_id}",
                headers={"Authorization": f"Bearer {api_key}"},
            )
        if response.status_code != 200:
            logger.error(
                f"Resend received-email fetch failed ({response.status_code}): {response.text[:200]}"
            )
            return None
        return response.json()
    except Exception as e:
        logger.error(f"Resend received-email fetch error: {e}")
        return None


async def resolve_workspace(
    db: AsyncSession, to_addresses: list[str], from_email: str
) -> Workspace | None:
    if to_addresses:
        result = await db.execute(
            select(Workspace).where(
                func.lower(Workspace.resend_from_email).in_(to_addresses)
            )
        )
        matches = result.scalars().all()
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            for workspace in matches:
                if workspace.resend_api_key_encrypted:
                    return workspace
            return matches[0]

    if from_email:
        lead_rows = await db.execute(
            select(Lead).where(func.lower(Lead.email) == from_email)
        )
        leads = lead_rows.scalars().all()
        workspace_ids = {lead.workspace_id for lead in leads}
        if len(workspace_ids) == 1:
            result = await db.execute(
                select(Workspace).where(Workspace.id == next(iter(workspace_ids)))
            )
            return result.scalar_one_or_none()

    result = await db.execute(
        select(Workspace).where(Workspace.resend_api_key_encrypted.isnot(None))
    )
    keyed = result.scalars().all()
    if len(keyed) == 1:
        return keyed[0]
    return None


async def ingest_received_email(db: AsyncSession, payload: dict) -> dict:
    """Store an inbound Resend email as a ReplyEvent.

    Returns {"status": ..., "reply_id": ..., "workspace_id": ...}. Classification
    is left to the caller so the webhook can respond quickly.
    """
    if payload.get("type") != "email.received":
        return {"status": "ignored"}

    data = payload.get("data") or {}
    email_id = data.get("email_id")
    from_email = (data.get("from") or "").strip().lower()
    to_addresses = [str(addr).strip().lower() for addr in (data.get("to") or [])]

    if not email_id or not from_email:
        return {"status": "invalid"}

    workspace = await resolve_workspace(db, to_addresses, from_email)
    if not workspace:
        logger.warning(f"Resend inbound: no workspace for {from_email} -> {to_addresses}")
        return {"status": "no_workspace"}

    api_key = None
    if workspace.resend_api_key_encrypted:
        try:
            api_key = _decrypt(workspace.resend_api_key_encrypted)
        except Exception:
            api_key = None
    api_key = api_key or settings.resend_api_key
    if not api_key:
        logger.error(f"Resend inbound: workspace {workspace.id} has no Resend API key")
        return {"status": "no_api_key"}

    content = await fetch_received_email(api_key, email_id)
    if not content:
        return {"status": "fetch_failed", "workspace_id": workspace.id}

    lead_result = await db.execute(
        select(Lead).where(
            Lead.workspace_id == workspace.id,
            func.lower(Lead.email) == from_email,
        )
    )
    lead = lead_result.scalars().first()
    if not lead:
        return {"status": "no_lead", "workspace_id": workspace.id}

    headers = content.get("headers") or {}
    message_id = (
        content.get("message_id")
        or data.get("message_id")
        or _header(headers, "message-id")
        or f"resend-{email_id}"
    )
    thread_id = _header(headers, "references") or _header(headers, "in-reply-to")

    existing = await db.execute(
        select(ReplyEvent).where(
            ReplyEvent.workspace_id == workspace.id,
            ReplyEvent.source_message_id == message_id,
        )
    )
    if existing.scalar_one_or_none():
        return {"status": "duplicate", "workspace_id": workspace.id}

    from_header = _header(headers, "from") or content.get("from") or from_email
    from_name, from_addr = parseaddr(from_header)
    body_text = content.get("text") or _strip_html(content.get("html") or "")
    received_at = _parse_datetime(data.get("created_at") or content.get("created_at"))

    reply = ReplyEvent(
        workspace_id=workspace.id,
        campaign_id=lead.campaign_id,
        lead_id=lead.id,
        source="resend",
        source_message_id=message_id,
        source_thread_id=thread_id,
        from_email=(from_addr or from_email).lower(),
        from_name=from_name or None,
        subject=content.get("subject") or data.get("subject"),
        body_text=(body_text or "")[:100000],
        body_html=content.get("html"),
        received_at=received_at,
    )
    db.add(reply)
    await db.commit()
    await db.refresh(reply)

    return {
        "status": "processed",
        "reply_id": reply.id,
        "workspace_id": workspace.id,
    }
