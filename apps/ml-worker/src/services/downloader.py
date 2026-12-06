import asyncio
import re
from dataclasses import dataclass

import httpx
import structlog
import yt_dlp

from config import settings
from messaging.consumer import NonRetryableError

log = structlog.get_logger()

HASHTAG_RE = re.compile(r"#(\w+)", re.UNICODE)
PERMANENT_MARKERS = (
    "private",
    "login required",
    "not available",
    "unavailable",
    "removed",
    "unsupported url",  # e.g. a bare image link: retrying never helps
)


@dataclass
class Downloaded:
    video: bytes
    meta: dict


@dataclass
class PostInfo:
    media_type: str  # "video" | "image" | "carousel"
    meta: dict


def _extract(url: str) -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
        "format": "best[ext=mp4]/best",
        "socket_timeout": settings.DOWNLOAD_TIMEOUT_SECONDS,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False)


def _media_url(info: dict) -> tuple[str, dict]:
    if info.get("url"):
        return info["url"], info.get("http_headers") or {}
    for f in info.get("requested_formats") or []:
        if f.get("url") and f.get("vcodec") not in (None, "none"):
            return f["url"], f.get("http_headers") or info.get("http_headers") or {}
    raise NonRetryableError("no downloadable media url")


def _extract_post(url: str) -> dict:
    # process=False returns the raw extractor result: image posts don't fail
    # with "There is no video in this post" and carousels aren't expanded into
    # per-item format selection.
    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "ignore_no_formats_error": True,
        "socket_timeout": settings.DOWNLOAD_TIMEOUT_SECONDS,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False, process=False)


async def _run_extractor(fn, url: str) -> dict:
    try:
        return await asyncio.to_thread(fn, url)
    except yt_dlp.utils.DownloadError as err:
        msg = str(err).lower()
        if any(m in msg for m in PERMANENT_MARKERS):
            raise NonRetryableError(f"unavailable: {str(err)[:200]}") from err
        raise


def _meta(info: dict) -> dict:
    caption = (info.get("description") or "").strip() or None
    thumbnail = info.get("thumbnail")
    if not thumbnail:
        thumbs = [t.get("url") for t in info.get("thumbnails") or [] if t.get("url")]
        if not thumbs:  # carousel: use the first item's
            first = next(iter(info.get("entries") or []), None) or {}
            thumbs = [first.get("thumbnail")] if first.get("thumbnail") else [
                t.get("url") for t in first.get("thumbnails") or [] if t.get("url")
            ]
        thumbnail = thumbs[-1] if thumbs else None
    return {
        "creator_username": info.get("channel") or info.get("uploader") or info.get("uploader_id"),
        "caption": caption,
        "hashtags": sorted({t.lower() for t in HASHTAG_RE.findall(caption or "")}),
        "thumbnail_url": thumbnail,
    }


def hashtags_of(caption: str | None) -> list[str]:
    return sorted({t.lower() for t in HASHTAG_RE.findall(caption or "")})


async def probe_media(url: str) -> str | None:
    """
    What a direct link (e.g. a DM attachment's lookaside.fbsbx.com URL) serves:
    "image", "video", or None if unknown. Reads only the response headers.
    """
    timeout = httpx.Timeout(settings.DOWNLOAD_TIMEOUT_SECONDS)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            async with client.stream("GET", url) as resp:
                if resp.status_code in (403, 404, 410):
                    raise NonRetryableError(f"source link unavailable (HTTP {resp.status_code})")
                resp.raise_for_status()
                ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
    except httpx.HTTPError as err:
        log.warning("probe.failed", error=type(err).__name__)
        return None
    if ctype.startswith("image/"):
        return "image"
    if ctype.startswith("video/"):
        return "video"
    return None


async def inspect_post(url: str) -> PostInfo:
    """Classify a post as video / image / carousel and read its metadata."""
    info = await _run_extractor(_extract_post, url)
    if info.get("_type") == "playlist" or info.get("entries"):
        media_type = "carousel"
    elif info.get("formats") or info.get("url"):
        media_type = "video"
    else:
        media_type = "image"
    return PostInfo(media_type=media_type, meta=_meta(info))


async def download_video(url: str) -> Downloaded:
    info = await _run_extractor(_extract, url)

    duration = info.get("duration")
    if duration and duration > settings.MAX_AUDIO_SECONDS:
        raise NonRetryableError(f"video too long ({int(duration)}s)")

    media_url, headers = _media_url(info)
    chunks: list[bytes] = []
    size = 0
    timeout = httpx.Timeout(settings.DOWNLOAD_TIMEOUT_SECONDS)

    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        async with client.stream("GET", media_url, headers=headers) as resp:
            resp.raise_for_status()
            declared = int(resp.headers.get("content-length") or 0)
            if declared > settings.MAX_VIDEO_BYTES:
                raise NonRetryableError(f"video too large ({declared} bytes)")
            async for chunk in resp.aiter_bytes(64 * 1024):
                size += len(chunk)
                if size > settings.MAX_VIDEO_BYTES:
                    raise NonRetryableError("video exceeds MAX_VIDEO_BYTES")
                chunks.append(chunk)

    caption = (info.get("description") or info.get("title") or "").strip() or None
    meta = {
        "creator_username": info.get("uploader") or info.get("channel") or info.get("uploader_id"),
        "caption": caption,
        "hashtags": sorted({t.lower() for t in HASHTAG_RE.findall(caption or "")}),
        "thumbnail_url": info.get("thumbnail"),
    }
    log.info("download.done", bytes=size)
    return Downloaded(video=b"".join(chunks), meta=meta)