/**
 * Manual Instagram Reel run for the Spanish news config.
 *
 *   npx tsx scripts/instagram-reel.ts --preview [--job <id>]   # render locally, no upload/publish
 *   npx tsx scripts/instagram-reel.ts --publish [--job <id>]   # publish now (records today's slot)
 */
import { config } from "dotenv";
config({ quiet: true });

import { ObjectId } from "mongodb";
import { getMongoDatabase } from "@/lib/db/mongodb";
import type { NewsAutoGenerationConfig, NewsAutoGenerationJob } from "@/lib/db/auto-generation-news";
import { generateReelContent, detectSubjectBox, pickBestForInstagram } from "@/lib/instagram/content";
import { renderInstagramReel } from "@/lib/instagram/render-reel";
import { publishDailyReel } from "@/lib/instagram/publisher";

const CONFIG_ID = "696f3b5ce28ada7ce55ed7f0"; // Brillo Latino (ES news)

function arg(name: string) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const db = await getMongoDatabase();
  const cfg = await db
    .collection<NewsAutoGenerationConfig>("auto_generation_configs_news")
    .findOne({ _id: new ObjectId(CONFIG_ID) });
  if (!cfg) throw new Error("Config not found");
  const username = cfg.instagram?.autoPublish?.username || "brillolatino_oficial";
  const jobId = arg("--job");

  if (process.argv.includes("--publish")) {
    const date = new Date().toISOString().slice(0, 10);
    await db.collection("instagram_posts").updateOne(
      { username, date },
      { $setOnInsert: { username, date, status: "processing", attempts: 1, startedAt: new Date() } },
      { upsert: true }
    );
    const post = await publishDailyReel(cfg, username, date, { jobId });
    console.log(post);
    process.exit(0);
  }

  // --preview
  const jobs = db.collection<NewsAutoGenerationJob>("auto_generation_queue_news");
  let job = jobId ? await jobs.findOne({ _id: new ObjectId(jobId) }) : null;
  if (!job) {
    const recent = await jobs
      .find({ configId: CONFIG_ID, status: "completed", createdAt: { $gte: new Date(Date.now() - 24 * 3600_000) } })
      .sort({ createdAt: -1 })
      .limit(15)
      .toArray();
    const picked = await pickBestForInstagram(recent.map((j) => ({ id: String(j._id), title: j.newsTitle })));
    job = recent.find((j) => String(j._id) === picked) ?? recent[0];
  }
  if (!job) throw new Error("No job");
  const [content, box] = await Promise.all([
    generateReelContent(job.newsTitle, job.newsSummary),
    detectSubjectBox(job.newsImageUrl),
  ]);
  console.log(JSON.stringify({ job: String(job._id), title: job.newsTitle, box, content }, null, 2));
  const r = await renderInstagramReel({
    imageUrl: job.newsImageUrl,
    headline: content.headline,
    beats: content.beats,
    subjectBox: box,
    audioUrl: job.selectedResources?.audioUrl,
    audioStart: job.selectedResources?.audioTrimStart,
    jobId: String(job._id),
    handle: `@${username}`,
    upload: false,
  });
  console.log(`🎬 Preview: ${r.localPath} (${r.duration}s)`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
