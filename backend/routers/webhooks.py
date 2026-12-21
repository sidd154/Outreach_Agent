import json
import logging
import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.config import settings
from backend.database import AsyncSessionLocal, get_db
from backend.models.lead import Lead
from backend.models.reply import ReplyEvent
from backend.models.workspace import Workspace
from backend.services.gmail_reader import _classify_and_draft
from backend.services.resend_inbound import (
    ingest_received_email,
    verify_webhook_signature,
)

logger = logging.getLogger(__name__)

router = APIRouter()


async def _bg_classify(reply_id: uuid.UUID, workspace_id: uuid.UUID):
    async with AsyncSessionLocal() as db:
        reply_res = await db.execute(select(ReplyEvent).where(ReplyEvent.id == reply_id))
        reply = reply_res.scalar_one_or_none()
        if not reply:
            return

        ws_res = await db.execute(select(Workspace).where(Workspace.id == workspace_id))
        workspace = ws_res.scalar_one_or_none()
        if not workspace:
            return

        await _classify_and_draft(reply, workspace, db)

        if reply.lead_id:
            lead_res = await db.execute(select(Lead).where(Lead.id == reply.lead_id))
            lead = lead_res.scalar_one_or_none()
            if lead:
                lead.status = (
                    "suppressed" if reply.classification == "unsubscribe" else "replied"
                )

        await db.commit()


@router.post("/resend")
async def resend_webhook(
    request: Request,
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
):
    raw_body = await request.body()

    if settings.resend_webhook_secret:
        if not verify_webhook_signature(
            raw_body, request.headers, settings.resend_webhook_secret
        ):
            raise HTTPException(status_code=401, detail="Invalid webhook signature")
    elif settings.environment != "development":
        raise HTTPException(
            status_code=503, detail="RESEND_WEBHOOK_SECRET is not configured"
        )

    try:
        payload = json.loads(raw_body or b"{}")
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    result = await ingest_received_email(db, payload)
    status = result.get("status")

    if status == "fetch_failed":
        raise HTTPException(
            status_code=502,
            detail="Could not fetch the received email from Resend; retry",
        )

    reply_id = result.get("reply_id")
    workspace_id = result.get("workspace_id")
    if reply_id and workspace_id:
        background_tasks.add_task(_bg_classify, reply_id, workspace_id)

    return {"status": status}
