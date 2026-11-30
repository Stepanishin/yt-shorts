/**
 * Stores the Instagram Graph API system user token in MongoDB, encrypted,
 * so the daily Reel publisher can use it.
 *
 * Usage (IG user id is shown next to the account in the app's API setup):
 *   INSTAGRAM_ACCESS_TOKEN=... npx tsx scripts/instagram-connect.ts <ig-user-id>
 * (or put INSTAGRAM_ACCESS_TOKEN in .env, run, then remove it from .env)
 */
import { config } from "dotenv";
config({ quiet: true });

import { saveAccount } from "@/lib/instagram/api";

async function main() {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN;
  const igUserId = process.argv[2] || process.env.INSTAGRAM_USER_ID;
  if (!token) throw new Error("Set INSTAGRAM_ACCESS_TOKEN");
  if (!igUserId) throw new Error("Pass the Instagram user id as the first argument");
  const account = await saveAccount(igUserId, token);
  console.log(`✅ Connected @${account.username} (ig user id ${account.igUserId})`);
  process.exit(0);
}

main().catch((e) => {
  console.error("❌", e instanceof Error ? e.message : e);
  process.exit(1);
});
