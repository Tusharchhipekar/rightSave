// DM share flow end to end: signed webhook -> api-backend -> Kafka -> ml-worker
// -> content-processed -> api-backend, using Meta's documented attachment shape
// (https://developers.facebook.com/documentation/instagram-platform/webhooks/new):
// payload { ig_post_media_id, title (the caption), url (lookaside.fbsbx.com
// CDN link) }, with legacy `share` + `ig_post` both present for one post.
//
// Real lookaside links can't be minted, so a local server stands in for
// lookaside.fbsbx.com and serves real media generated with ffmpeg.
// Needs: api-backend, ml-worker (with Mistral key), Kafka, Postgres, ffmpeg.
// Run: bun run test:dm-share
import { createHmac, randomUUID } from "node:crypto";
import { $ } from "bun";
import { prisma } from "@repo/db-prisma";

const WEBHOOK = `http://localhost:${process.env.API_BACKEND_PORT ?? "4002"}/webhooks/instagram`;
const APP_SECRET = process.env.IG_APP_SECRET ?? "";
const CDN_PORT = Number(process.env.FAKE_CDN_PORT ?? 4998);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 240_000);

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  -> ${JSON.stringify(detail)}`}`);
};

// ---- fake lookaside CDN with real media ----
const jpeg = new Uint8Array(
  await $`ffmpeg -loglevel error -f lavfi -i testsrc=size=320x320:rate=1 -frames:v 1 -f image2pipe -vcodec mjpeg pipe:1`.arrayBuffer(),
);
const mp4 = new Uint8Array(
  await $`ffmpeg -loglevel error -f lavfi -i testsrc=size=320x568:rate=15 -f lavfi -i sine=frequency=440 -t 3 -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags frag_keyframe+empty_moov -f mp4 pipe:1`.arrayBuffer(),
);

const assets: Record<string, { body: Uint8Array; type: string } | { status: number }> = {};
const cdn = Bun.serve({
  port: CDN_PORT,
  fetch(req) {
    const asset = new URL(req.url).searchParams.get("asset_id") ?? "";
    const a = assets[asset];
    if (!a) return new Response("not found", { status: 404 });
    if ("status" in a) return new Response("gone", { status: a.status });
    return new Response(a.body, { headers: { "content-type": a.type } });
  },
});
const cdnUrl = (asset: string) =>
  `http://127.0.0.1:${CDN_PORT}/ig_messaging_cdn/?asset_id=${asset}&signature=${randomUUID()}`;

// ---- signed webhook ----
const sign = (raw: string) => "sha256=" + createHmac("sha256", APP_SECRET).update(raw).digest("hex");
const dm = async (senderId: string, attachments: unknown[]) => {
  const raw = JSON.stringify({
    object: "instagram",
    entry: [
      {
        id: "bot",
        time: Date.now(),
        messaging: [
          {
            sender: { id: senderId },
            recipient: { id: "bot" },
            timestamp: Date.now(),
            message: { mid: `mid-${randomUUID()}`, attachments },
          },
        ],
      },
    ],
  });
  const res = await fetch(WEBHOOK, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": sign(raw) },
    body: raw,
  });
  if (res.status !== 200) throw new Error(`webhook returned ${res.status}`);
};

const suffix = Date.now().toString(36);
const senderId = `igtest-${suffix}`;
const user = await prisma.user.create({
  data: { username: `dmshare-${suffix}`, email: `dmshare-${suffix}@example.test` },
});
await prisma.instagramAccount.create({ data: { userId: user.id, igUserId: senderId } });

const waitFor = async (sourceUrl: string, done: (s: string) => boolean) => {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const row = await prisma.content.findFirst({
      where: { userId: user.id, sourceUrl },
      select: {
        type: true, status: true, mediaType: true, caption: true,
        hashtags: true, transcript: true, ingestAttempts: true,
      },
    });
    if ((row && done(row.status)) || Date.now() > deadline) return row;
    await Bun.sleep(1000);
  }
};

try {
  // 1. Image post, legacy share + ig_post in one webhook (Meta's transition payload).
  const imgAsset = `1813949454${Date.now()}`;
  assets[imgAsset] = { body: jpeg, type: "image/jpeg" };
  const imgUrl = cdnUrl(imgAsset);
  const imgPayload = {
    ig_post_media_id: imgAsset,
    title: "Weekend paneer tikka, smoky and simple #Food #Recipes",
    url: imgUrl,
  };
  await dm(senderId, [
    { type: "share", payload: imgPayload },
    { type: "ig_post", payload: imgPayload },
  ]);

  // 2. Reel share whose CDN link serves an mp4.
  const vidAsset = `1799${Date.now()}`;
  assets[vidAsset] = { body: mp4, type: "video/mp4" };
  const vidUrl = cdnUrl(vidAsset);
  await dm(senderId, [
    { type: "ig_reel", payload: { reel_video_id: vidAsset, title: "Two-minute desk stretch #mobility", url: vidUrl } },
  ]);

  // 3. Post whose CDN link has expired.
  const goneAsset = `1700${Date.now()}`;
  assets[goneAsset] = { status: 403 };
  const goneUrl = cdnUrl(goneAsset);
  await dm(senderId, [{ type: "ig_post", payload: { ig_post_media_id: goneAsset, title: "gone", url: goneUrl } }]);

  const settled = (s: string) => s === "ready" || s === "failed";
  const [img, vid, gone] = await Promise.all([
    waitFor(imgUrl, settled),
    waitFor(vidUrl, settled),
    waitFor(goneUrl, (s) => s === "failed"),
  ]);

  const count = await prisma.content.count({ where: { userId: user.id } });
  check("share + ig_post for one post saves one item", count === 3, count);

  check("image post: type post, ready", img?.type === "post" && img?.status === "ready", img);
  check("image post: mediaType image", img?.mediaType === "image", img?.mediaType);
  check("image post: caption is Meta's title", img?.caption === imgPayload.title, img?.caption);
  check(
    "image post: hashtags parsed from the title",
    JSON.stringify(img?.hashtags) === JSON.stringify(["food", "recipes"]),
    img?.hashtags,
  );
  const [emb] = await prisma.$queryRaw<{ has: boolean }[]>`
    SELECT embedding IS NOT NULL AS has FROM "Content" WHERE "userId" = ${user.id} AND "sourceUrl" = ${imgUrl}`;
  check("image post: embedded for search", emb?.has === true, emb);

  check("reel via CDN mp4: type reel, ready", vid?.type === "reel" && vid?.status === "ready", vid);
  check("reel via CDN mp4: mediaType video", vid?.mediaType === "video", vid?.mediaType);
  check(
    "reel via CDN mp4: caption is Meta's title, not the CDN file name",
    vid?.caption === "Two-minute desk stretch #mobility",
    vid?.caption,
  );

  check("expired CDN link: failed without automatic retries", gone?.status === "failed" && gone?.ingestAttempts === 1, gone);
} finally {
  cdn.stop(true);
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
