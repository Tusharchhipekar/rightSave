from datetime import datetime, timezone
from urllib.parse import urlparse

import structlog
from pydantic import ValidationError

from config import settings
from messaging.consumer import NonRetryableError
from messaging.producer import publish_failed, publish_processing, publish_ready
from schemas.schemas import ContentIngest
from services.downloader import download_video, hashtags_of, inspect_post, probe_media
from services.embedder import embed_text
from services.oembed import fetch_oembed
from services.summarizer import summarize
from services.thumbnail import store_thumbnail
from transcribes.router import transcribe

log = structlog.get_logger()

SUPPORTED_TYPES = {"reel", "post"}  # screenshot / tweet / notion_page come later


def _is_permalink(url: str) -> bool:
    """instagram.com post/reel URLs don't expire; DM attachment CDN links do."""
    host = (urlparse(url).hostname or "").lower()
    return host == "instagram.com" or host.endswith(".instagram.com")


async def handle_ingest(payload: dict) -> None:
    try:
        job = ContentIngest.model_validate(payload)
    except ValidationError as err:
        raise NonRetryableError(f"invalid ingest payload: {err}") from err

    cid, uid = job.contentId, job.userId
    bound = log.bind(content_id=cid, user_id=uid, type=job.type)

    if job.type not in SUPPORTED_TYPES:
        raise NonRetryableError(f"unsupported type: {job.type}")

    source_url = str(job.sourceUrl)

    age = (datetime.now(timezone.utc) - job.receivedAt).total_seconds()
    if age > settings.MAX_JOB_AGE_SECONDS and not _is_permalink(source_url):
        # receivedAt is when the CDN link was issued. Republishing the same link
        # can't make it valid again, so this is final; re-sharing gets a new link.
        await publish_failed(
            cid, uid, error=f"source link likely expired ({int(age)}s old)", retryable=False
        )
        bound.warning("pipeline.skipped_stale", age_s=int(age))
        return

    await publish_processing(cid, uid)
    bound.info("pipeline.started")

    permalink = _is_permalink(source_url)
    media_type = "video"
    meta: dict = {}
    transcript: str | None = None
    if permalink:
        if job.type == "post":
            post = await inspect_post(source_url)
            media_type, meta = post.media_type, post.meta
    else:
        # DM shares arrive as lookaside.fbsbx.com CDN links that serve the
        # media itself: there's no page to read metadata from, so ask the
        # link what it is. Video or unknown goes to yt-dlp as before.
        if await probe_media(source_url) == "image":
            media_type = "image"
            meta = {"thumbnail_url": source_url}

    if media_type == "video":
        dl = await download_video(source_url)  # bytes in memory only
        # For a bare CDN link yt-dlp's "title" is the file name, not a caption.
        meta = dl.meta if permalink else {"thumbnail_url": dl.meta.get("thumbnail_url")}
        transcript = await transcribe(dl.video)
        del dl  # never keep media bytes

    # The caption Meta sent with the DM share (payload.title).
    if not meta.get("caption") and job.caption:
        meta["caption"] = job.caption
        meta["hashtags"] = hashtags_of(job.caption)

    oembed = await fetch_oembed(source_url)  # {} until Meta approves
    meta = {**meta, **{k: v for k, v in oembed.items() if v}}
    thumbnail_url = await store_thumbnail(cid, meta.get("thumbnail_url"))

    # returns None on any failure, so a summary problem never fails the job
    summary = await summarize(
        caption=meta.get("caption"),
        transcript=transcript,
    )

    embed_input = " ".join(
        part
        for part in (
            meta.get("caption"),
            " ".join(meta.get("hashtags", [])),
            transcript,
        )
        if part
    )
    if not embed_input:
        # e.g. an image post with no caption: no text to search on (no OCR yet)
        raise NonRetryableError(f"nothing to index for {media_type} {job.type}")
    embedding = await embed_text(embed_input)

    await publish_ready(
        cid,
        uid,
        embedding=embedding,
        media_type=media_type,
        creator_username=meta.get("creator_username"),
        caption=meta.get("caption"),
        hashtags=meta.get("hashtags", []),
        thumbnail_url=thumbnail_url,
        transcript=transcript,
        summary=summary,
    )
    bound.info("pipeline.ready")


async def handle_dead_letter(payload: dict | None, error: Exception) -> None:
    """Called after a job is dead-lettered so the Content row doesn't stay 'processing'."""
    if not payload:
        return
    cid, uid = payload.get("contentId"), payload.get("userId")
    if not cid or not uid:
        return
    await publish_failed(
        cid,
        uid,
        error=str(error) or type(error).__name__,
        retryable=not isinstance(error, NonRetryableError),
    )