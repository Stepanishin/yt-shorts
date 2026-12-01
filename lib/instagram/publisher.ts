/**
 * Daily Instagram Reel auto-publisher.
 *
 * For each news config with `instagram.autoPublish.enabled`, once per UTC day
 * after the configured time: pick the best completed news job of the last 24h,
 * generate Reel text, render the Instagram template, publish, post first comment.
 * State lives in `instagram_posts` (one doc per account per day, max 3 attempts).
 */
import { ObjectId } from "mongodb";
import { getMongoDatabase } from "@/lib/db/mongodb";
import type { NewsAutoGenerationConfig, NewsAutoGenerationJob } from "@/lib/db/auto-generation-news";
import { generateReelContent, detectSubjectBox, pickBestForInstagram } from "./content";
import { renderInstagramReel } from "./render-reel";
import { getAccountToken, publishReel, commentOnMedia } from "./api";

const POSTS = "instagram_posts";
const MAX_ATTEMPTS = 3;
const STALE_LOCK_MS = 60 * 60_000;
const RETRY_AFTER_MS = 30 * 60_000;

export interface InstagramPost {
  _id?: ObjectId;
  username: string;
  date: string; // YYYY-MM-DD (UTC)
  status: "processing" | "published" | "failed";
  attempts: number;
  startedAt: Date;
  jobId?: string;
  newsTitle?: string;
  reelUrl?: string;
  caption?: string;
  mediaId?: string;
  permalink?: string;
  commentId?: string;
  error?: string;
  publishedAt?: Date;
}

let running = false;
let indexReady = false;

async function postsCollection() {
  const db = await getMongoDatabase();
  const col = db.collection<InstagramPost>(POSTS);
  if (!indexReady) {
    await col.createIndex({ username: 1, date: 1 }, { unique: true });
    indexReady = true;
  }
  return col;
}

/** Claims today's slot for the account. Returns false if done, in progress or exhausted. */
async function claimSlot(username: string, date: string): Promise<boolean> {
  const col = await postsCollection();
  const existing = await col.findOne({ username, date });
  const now = new Date();
  if (!existing) {
    try {
      await col.insertOne({ username, date, status: "processing", attempts: 1, startedAt: now });
      return true;
    } catch {
      return false; // another instance claimed it
    }
  }
  if (existing.status === "published" || existing.attempts >= MAX_ATTEMPTS) return false;
  const age = now.getTime() - new Date(existing.startedAt).getTime();
  if (existing.status === "processing" && age < STALE_LOCK_MS) return false;
  if (existing.status === "failed" && age < RETRY_AFTER_MS) return false;
  const r = await col.updateOne(
    { _id: existing._id, attempts: existing.attempts, status: existing.status },
    { $set: { status: "processing", startedAt: now }, $inc: { attempts: 1 }, $unset: { error: "" } }
  );
  return r.modifiedCount === 1;
}

export async function publishDailyReel(
  config: NewsAutoGenerationConfig,
  username: string,
  date: string,
  options: { jobId?: string } = {}
): Promise<InstagramPost> {
  const db = await getMongoDatabase();
  const col = await postsCollection();
  const jobs = db.collection<NewsAutoGenerationJob>("auto_generation_queue_news");
  const format = config.instagram?.autoPublish?.format ?? "classic";

  try {
    // 1. Candidate: explicit job, or best of last 24h not yet posted
    let job: NewsAutoGenerationJob | null;
    if (options.jobId) {
      job = await jobs.findOne({ _id: new ObjectId(options.jobId) });
    } else {
      // distinct() is not allowed with the strict Stable API client
      const postedJobIds = (
        await col.find({ username, status: "published" }, { projection: { jobId: 1 } }).toArray()
      )
        .map((p) => p.jobId)
        .filter((id): id is string => !!id);
      const candidates = await jobs
        .find({
          configId: String(config._id),
          status: "completed",
          newsImageUrl: { $exists: true, $ne: "" },
          createdAt: { $gte: new Date(Date.now() - 24 * 3600_000) },
          _id: { $nin: postedJobIds.map((id) => new ObjectId(id)) },
        })
        .sort({ createdAt: -1 })
        .limit(15)
        .toArray();
      if (candidates.length === 0) throw new Error("No completed news jobs in the last 24h");
      // Classic format needs the sticker-free variant; prefer jobs that have it
      const withVariant = candidates.filter((j) => j.results?.instagramVideoUrl);
      const pool = format === "classic" && withVariant.length > 0 ? withVariant : candidates;
      const pickedId = await pickBestForInstagram(pool.map((j) => ({ id: String(j._id), title: j.newsTitle })));
      job = pool.find((j) => String(j._id) === pickedId) ?? pool[0];
    }
    if (!job) throw new Error(`Job ${options.jobId} not found`);
    const jobId = String(job._id);
    await col.updateOne({ username, date }, { $set: { jobId, newsTitle: job.newsTitle } });

    // 2. Caption/comment always from GPT; video depends on format
    let content: Awaited<ReturnType<typeof generateReelContent>>;
    let videoUrl: string;
    if (format === "classic") {
      content = await generateReelContent(job.newsTitle, job.newsSummary);
      videoUrl = job.results?.instagramVideoUrl || job.results?.renderedVideoUrl || "";
      if (!videoUrl) throw new Error(`Job ${jobId} has no rendered video`);
    } else {
      const [c, box] = await Promise.all([
        generateReelContent(job.newsTitle, job.newsSummary),
        detectSubjectBox(job.newsImageUrl),
      ]);
      content = c;
      const render = await renderInstagramReel({
        imageUrl: job.newsImageUrl,
        headline: content.headline,
        beats: content.beats,
        subjectBox: box,
        audioUrl: job.selectedResources?.audioUrl,
        audioStart: job.selectedResources?.audioTrimStart,
        jobId,
        handle: `@${username}`,
      });
      videoUrl = render.videoUrl;
    }
    await col.updateOne({ username, date }, { $set: { reelUrl: videoUrl, caption: content.caption } });

    // 3. Publish + first comment
    const { igUserId, token } = await getAccountToken(username);
    const published = await publishReel(igUserId, token, videoUrl, content.caption);
    let commentId: string | undefined;
    if (content.firstComment) {
      try {
        commentId = await commentOnMedia(published.mediaId, token, content.firstComment);
      } catch (error) {
        console.error("Instagram first comment failed:", error);
      }
    }

    const update: Partial<InstagramPost> = {
      status: "published",
      mediaId: published.mediaId,
      permalink: published.permalink,
      commentId,
      publishedAt: new Date(),
    };
    await col.updateOne({ username, date }, { $set: update });
    console.log(`📸 Instagram Reel published @${username}: ${published.permalink || published.mediaId} — ${job.newsTitle}`);
    return (await col.findOne({ username, date }))!;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await col.updateOne({ username, date }, { $set: { status: "failed", error: message.slice(0, 2000) } });
    console.error(`❌ Instagram daily Reel failed @${username}:`, message);
    throw error;
  }
}

/** Scheduler entry point: safe to call every few minutes. */
export async function runInstagramAutoPublish(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const db = await getMongoDatabase();
    const configs = await db
      .collection<NewsAutoGenerationConfig>("auto_generation_configs_news")
      .find({ "instagram.autoPublish.enabled": true })
      .toArray();

    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    for (const config of configs) {
      const ap = config.instagram!.autoPublish!;
      const slot = new Date(`${date}T00:00:00Z`);
      slot.setUTCHours(ap.hourUtc, ap.minuteUtc ?? 0);
      if (now < slot) continue;
      if (!(await claimSlot(ap.username, date))) continue;
      await publishDailyReel(config, ap.username, date).catch(() => {
        /* logged and recorded in instagram_posts; retried on a later tick */
      });
    }
  } finally {
    running = false;
  }
}
