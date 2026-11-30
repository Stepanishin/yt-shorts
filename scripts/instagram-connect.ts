/**
 * Stores an Instagram (Instagram Login) long-lived access token in MongoDB,
 * encrypted, so the daily Reel publisher can use and refresh it.
 *
 * Usage:
 *   INSTAGRAM_ACCESS_TOKEN=... npx tsx scripts/instagram-connect.ts
 * (or put INSTAGRAM_ACCESS_TOKEN in .env, run, then remove it from .env)
 */
import { config } from "dotenv";
config({ quiet: true });

import { saveAccount } from "@/lib/instagram/api";

async function main() {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN;
  if (!token) throw new Error("Set INSTAGRAM_ACCESS_TOKEN");
  const account = await saveAccount(token);
  console.log(`✅ Connected @${account.username} (ig user id ${account.igUserId})`);
  process.exit(0);
}

main().catch((e) => {
  console.error("❌", e instanceof Error ? e.message : e);
  process.exit(1);
});
