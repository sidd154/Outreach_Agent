from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Request
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from typing import Dict, Any
import asyncio

from backend.database import get_db
from backend.models.workspace import Workspace
from backend.schemas.workspace import WorkspaceCreate, WorkspaceUpdate, WorkspaceResponse
from backend.auth import get_current_workspace, create_api_key
from backend.services.resend_sender import validate_resend_key, _encrypt, _decrypt
from backend.services.llm import validate_ollama_credentials
from backend.services.pdf_parser import save_and_parse_pdf, enrich_product_from_pdf
from backend.services.gmail_reader import get_oauth_url, handle_oauth_callback
from backend.config import settings

router = APIRouter()


def _ollama_ready(workspace: Workspace) -> bool:
    provider = (workspace.llm_provider or settings.llm_provider or "").strip().lower()
    if provider != "ollama":
        return False
    base = (workspace.ollama_base_url or settings.ollama_base_url or "").lower()
    is_local = "127.0.0.1" in base or "localhost" in base
    return bool(
        is_local or workspace.ollama_api_key_encrypted or settings.ollama_api_key
    )

@router.post("/init")
async def init_workspace(data: WorkspaceCreate, db: AsyncSession = Depends(get_db)):
    # Check if a workspace with this name already exists (using first() to avoid MultipleResultsFound)
    result = await db.execute(select(Workspace).where(Workspace.name == data.name))
    workspace = result.scalars().first()
    
    if workspace:
        if workspace.api_key_encrypted:
            try:
                plain_key = _decrypt(workspace.api_key_encrypted)
            except Exception:
                # If decryption fails (e.g. encryption key changed), generate a fresh one
                plain_key, hashed_key = create_api_key()
                workspace.api_key_hash = hashed_key
                workspace.api_key_encrypted = _encrypt(plain_key)
        else:
            # Workspace exists but has no api_key_encrypted, generate it
            plain_key, hashed_key = create_api_key()
            workspace.api_key_hash = hashed_key
            workspace.api_key_encrypted = _encrypt(plain_key)
    else:
        plain_key, hashed_key = create_api_key()
        workspace = Workspace(
            name=data.name,
            api_key_hash=hashed_key,
            api_key_encrypted=_encrypt(plain_key)
        )
        db.add(workspace)
        
    await db.commit()
    await db.refresh(workspace)
    return {"api_key": plain_key, "workspace_id": workspace.id}

@router.post("/login")
async def login_workspace(data: Dict[str, str], db: AsyncSession = Depends(get_db)):
    email = data.get("email")
    password = data.get("password")
    
    # Auto-initialize default workspace if database is empty (chicken-and-egg fix)
    total_result = await db.execute(select(Workspace))
    if not total_result.scalars().first():
        plain_key, hashed_key = create_api_key()
        default_ws = Workspace(
            name="Default Workspace",
            api_key_hash=hashed_key,
            api_key_encrypted=_encrypt(plain_key),
            login_email="pixelstudios@gmail.com",
            login_password="PixelOutreach!2026"
        )
        db.add(default_ws)
        await db.commit()

    # Check credentials (using first() to avoid MultipleResultsFound)
    result = await db.execute(
        select(Workspace).where(Workspace.login_email == email, Workspace.login_password == password)
    )
    workspace = result.scalars().first()
    if not workspace:
        raise HTTPException(status_code=401, detail="Invalid email or password")
        
    if workspace.api_key_encrypted:
        try:
            plain_key = _decrypt(workspace.api_key_encrypted)
        except Exception:
            plain_key, hashed_key = create_api_key()
            workspace.api_key_hash = hashed_key
            workspace.api_key_encrypted = _encrypt(plain_key)
            await db.commit()
    else:
        plain_key, hashed_key = create_api_key()
        workspace.api_key_hash = hashed_key
        workspace.api_key_encrypted = _encrypt(plain_key)
        await db.commit()
    
    return {"api_key": plain_key, "workspace_id": workspace.id}

@router.get("", response_model=WorkspaceResponse)
async def get_workspace(workspace: Workspace = Depends(get_current_workspace)):
    workspace.resend_credentials_set = False
    workspace.global_resend_active = False
    workspace.llm_provider = workspace.llm_provider or settings.llm_provider
    workspace.ollama_base_url = workspace.ollama_base_url or settings.ollama_base_url
    workspace.ollama_model = workspace.ollama_model or settings.ollama_model
    workspace.openai_configured = bool(workspace.openai_api_key_encrypted or settings.openai_api_key)
    workspace.resend_configured = bool(
        workspace.resend_api_key_encrypted or settings.resend_api_key
    )
    workspace.ollama_configured = _ollama_ready(workspace)
    workspace.smtp_configured = bool(workspace.smtp_host and workspace.smtp_username and workspace.smtp_password_encrypted)
    workspace.imap_configured = bool(workspace.imap_host and workspace.imap_username and workspace.imap_password_encrypted)
    return workspace

@router.put("", response_model=WorkspaceResponse)
async def update_workspace(
    data: WorkspaceUpdate,
    db: AsyncSession = Depends(get_db),
    workspace: Workspace = Depends(get_current_workspace)
):
    update_data = data.model_dump(exclude_unset=True)
    if "resend_api_key" in update_data:
        key = update_data.pop("resend_api_key")
        workspace.resend_api_key_encrypted = _encrypt(key) if key else None

    if "openai_api_key" in update_data:
        update_data.pop("openai_api_key")

    if "ollama_api_key" in update_data:
        key = update_data.pop("ollama_api_key")
        workspace.ollama_api_key_encrypted = _encrypt(key) if key else None

    if "smtp_password" in update_data:
        pwd = update_data.pop("smtp_password")
        workspace.smtp_password_encrypted = _encrypt(pwd) if pwd else None

    if "imap_password" in update_data:
        pwd = update_data.pop("imap_password")
        workspace.imap_password_encrypted = _encrypt(pwd) if pwd else None
    
    for key, value in update_data.items():
        setattr(workspace, key, value)
        
    await db.commit()
    await db.refresh(workspace)
    
    workspace.resend_credentials_set = False
    workspace.llm_provider = workspace.llm_provider or settings.llm_provider
    workspace.ollama_base_url = workspace.ollama_base_url or settings.ollama_base_url
    workspace.ollama_model = workspace.ollama_model or settings.ollama_model
    workspace.openai_configured = bool(workspace.openai_api_key_encrypted or settings.openai_api_key)
    workspace.resend_configured = bool(
        workspace.resend_api_key_encrypted or settings.resend_api_key
    )
    workspace.ollama_configured = _ollama_ready(workspace)
    workspace.smtp_configured = bool(workspace.smtp_host and workspace.smtp_username and workspace.smtp_password_encrypted)
    workspace.imap_configured = bool(workspace.imap_host and workspace.imap_username and workspace.imap_password_encrypted)

    return workspace

@router.post("/pdf-upload")
async def upload_pdf(
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    workspace: Workspace = Depends(get_current_workspace)
):
    if not file.filename.endswith('.pdf'):
        raise HTTPException(400, "Only PDF files allowed")
        
    content = await file.read()
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(400, "File too large")
        
    path, extracted_text = await save_and_parse_pdf(content, workspace.id)
    workspace.product_brochure_path = path
    workspace.product_brochure_extracted = extracted_text
    
    fields = await enrich_product_from_pdf(extracted_text, workspace)
    for k, v in fields.items():
        if hasattr(workspace, k) and v is not None:
            setattr(workspace, k, v)
            
    await db.commit()
    await db.refresh(workspace)
    return {
        "workspace": workspace,
        "fields_extracted": list(fields.keys())
    }

@router.post("/resend/verify")
async def verify_resend(
    data: Dict[str, str],
    db: AsyncSession = Depends(get_db),
    workspace: Workspace = Depends(get_current_workspace)
):
    api_key = (data.get("api_key") or "").strip()
    if not api_key:
        raise HTTPException(400, "api_key is required")

    valid, message = await validate_resend_key(api_key)
    if valid:
        workspace.resend_api_key_encrypted = _encrypt(api_key)
        workspace.resend_configured = True
        await db.commit()
    return {"valid": valid, "message": message}


@router.post("/ollama/verify")
async def verify_ollama(
    data: Dict[str, str],
    db: AsyncSession = Depends(get_db),
    workspace: Workspace = Depends(get_current_workspace)
):
    provided_key = (data.get("api_key") or "").strip()
    base_url = (
        data.get("base_url")
        or workspace.ollama_base_url
        or settings.ollama_base_url
        or ""
    ).strip()
    model = (
        data.get("model") or workspace.ollama_model or settings.ollama_model or ""
    ).strip()

    api_key = provided_key
    if not api_key and workspace.ollama_api_key_encrypted:
        try:
            api_key = _decrypt(workspace.ollama_api_key_encrypted)
        except Exception:
            api_key = ""
    api_key = api_key or settings.ollama_api_key

    valid, message, models = await validate_ollama_credentials(
        base_url, api_key, model
    )
    if valid:
        workspace.llm_provider = "ollama"
        workspace.ollama_base_url = base_url
        workspace.ollama_model = model
        if provided_key:
            workspace.ollama_api_key_encrypted = _encrypt(provided_key)
        await db.commit()
        await db.refresh(workspace)

    return {"valid": valid, "message": message, "models": models[:20]}

@router.get("/gmail/connect")
async def gmail_connect(workspace: Workspace = Depends(get_current_workspace)):
    url = get_oauth_url(workspace.id)
    return {"oauth_url": url}

@router.get("/gmail/callback")
async def gmail_callback(request: Request, db: AsyncSession = Depends(get_db)):
    code = request.query_params.get("code")
    state = request.query_params.get("state")
    if not code or not state:
        raise HTTPException(400, "Missing code or state")
    
    await handle_oauth_callback(code, state, db)
    frontend_url = settings.cors_origins[0] if settings.cors_origins else "http://localhost:3000"
    return RedirectResponse(url=f"{frontend_url}/dashboard/product?gmail=connected")

@router.get("/gmail/status")
async def gmail_status(workspace: Workspace = Depends(get_current_workspace)):
    return {"connected": workspace.gmail_connected, "email": workspace.gmail_email}

@router.post("/gmail/disconnect")
async def gmail_disconnect(
    db: AsyncSession = Depends(get_db),
    workspace: Workspace = Depends(get_current_workspace)
):
    workspace.gmail_connected = False
    workspace.gmail_access_token_encrypted = None
    workspace.gmail_refresh_token_encrypted = None
    workspace.gmail_email = None
    await db.commit()
    return {"status": "disconnected"}

@router.post("/gmail/poll-now")
async def gmail_poll(
    db: AsyncSession = Depends(get_db),
    workspace: Workspace = Depends(get_current_workspace)
):
    from backend.services.gmail_reader import poll_replies_for_workspace
    count = await poll_replies_for_workspace(workspace, db)
    return {"polled_count": count}

@router.get("/warmup-status")
async def warmup_status(workspace: Workspace = Depends(get_current_workspace)):
    return {
        "emails_sent_today": workspace.emails_sent_today,
        "domain_active_since": workspace.domain_active_since
    }

@router.post("/demo-leads")
async def seed_demo_leads(
    db: AsyncSession = Depends(get_db),
    workspace: Workspace = Depends(get_current_workspace)
):
    from backend.models.lead import Lead
    
    demo_leads = [
        {"org_name": "Stanford University", "contact_name": "Dr. John Hennessy", "email": "vishalrajkumar510@gmail.com", "website": "https://www.stanford.edu/"},
        {"org_name": "Harvard University", "contact_name": "Dr. Lawrence Bacow", "email": "dummyusefree@gmail.com", "website": "https://www.harvard.edu/"},
        {"org_name": "Pixel Studios", "contact_name": "Alex Mercer", "email": "john@pixel-studios.com", "website": "http://www.pixel-studios.com"}
    ]
    
    added_count = 0
    for lead_data in demo_leads:
        check = await db.execute(select(Lead).where(
            Lead.workspace_id == workspace.id,
            Lead.email == lead_data["email"]
        ))
        if check.scalar_one_or_none():
            continue
            
        lead = Lead(
            workspace_id=workspace.id,
            org_name=lead_data["org_name"],
            contact_name=lead_data["contact_name"],
            email=lead_data["email"],
            website=lead_data["website"],
            status="new"
        )
        db.add(lead)
        added_count += 1
        
    await db.commit()
    return {"status": "success", "added": added_count}
