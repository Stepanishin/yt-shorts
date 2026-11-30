/**
 * Minimal Instagram API (Instagram Login) client for publishing Reels.
 * Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing
 * Required token scopes: instagram_business_basic, instagram_business_content_publish,
 * instagram_business_manage_comments.
 */
import { encrypt, decrypt } from "@/lib/encryption";
import { getMongoDatabase } from "@/lib/db/mongodb";

const GRAPH = `https://graph.instagram.com/${process.env.INSTAGRAM_API_VERSION || "v23.0"}`;
const ACCOUNTS = "instagram_accounts";
const REFRESH_AFTER_DAYS = 7; // long-lived tokens last 60 days

export interface InstagramAccount {
  igUserId: string;
  username: string;
  encryptedToken: string;
  tokenRefreshedAt: Date;
  updatedAt: Date;
}

async function call<T>(method: "GET" | "POST", url: string, params: Record<string, string>): Promise<T> {
  const body = new URLSearchParams(params);
  const res = await fetch(method === "GET" ? `${url}?${body}` : url, {
    method,
    body: method === "POST" ? body : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!res.ok || json.error) {
    throw new Error(`Instagram API ${method} ${url.replace(GRAPH, "")}: ${json.error?.message || res.status}`);
  }
  return json;
}

export async function getMe(token: string) {
  return call<{ user_id: string; username: string }>("GET", `${GRAPH}/me`, {
    fields: "user_id,username",
    access_token: token,
  });
}

/** Stores (or replaces) the account token, encrypted. */
export async function saveAccount(token: string): Promise<InstagramAccount> {
  const me = await getMe(token);
  const db = await getMongoDatabase();
  const account: InstagramAccount = {
    igUserId: me.user_id,
    username: me.username,
    encryptedToken: encrypt(token),
    tokenRefreshedAt: new Date(),
    updatedAt: new Date(),
  };
  await db.collection<InstagramAccount>(ACCOUNTS).updateOne(
    { username: me.username },
    { $set: account },
    { upsert: true }
  );
  return account;
}

/** Returns a valid token for the account, refreshing it weekly. */
export async function getAccountToken(username: string): Promise<{ igUserId: string; token: string }> {
  const db = await getMongoDatabase();
  const acc = await db.collection<InstagramAccount>(ACCOUNTS).findOne({ username });
  if (!acc) throw new Error(`Instagram account @${username} not connected (run scripts/instagram-connect.ts)`);
  let token = decrypt(acc.encryptedToken);

  const ageDays = (Date.now() - new Date(acc.tokenRefreshedAt).getTime()) / 86_400_000;
  if (ageDays > REFRESH_AFTER_DAYS) {
    try {
      const r = await call<{ access_token: string }>("GET", "https://graph.instagram.com/refresh_access_token", {
        grant_type: "ig_refresh_token",
        access_token: token,
      });
      token = r.access_token;
      await db.collection<InstagramAccount>(ACCOUNTS).updateOne(
        { username },
        { $set: { encryptedToken: encrypt(token), tokenRefreshedAt: new Date(), updatedAt: new Date() } }
      );
      console.log(`🔑 Instagram token refreshed for @${username}`);
    } catch (error) {
      console.error(`Instagram token refresh failed for @${username} (token ${ageDays.toFixed(0)} days old):`, error);
    }
  }
  return { igUserId: acc.igUserId, token };
}

export interface PublishReelResult {
  mediaId: string;
  permalink?: string;
}

/** Creates a Reel container from a public video URL, waits for processing, publishes. */
export async function publishReel(
  igUserId: string,
  token: string,
  videoUrl: string,
  caption: string,
  coverOffsetMs = 1500
): Promise<PublishReelResult> {
  const container = await call<{ id: string }>("POST", `${GRAPH}/${igUserId}/media`, {
    media_type: "REELS",
    video_url: videoUrl,
    caption,
    share_to_feed: "true",
    thumb_offset: String(coverOffsetMs),
    access_token: token,
  });

  // Processing usually takes 10-60s
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    const s = await call<{ status_code: string; status?: string }>("GET", `${GRAPH}/${container.id}`, {
      fields: "status_code,status",
      access_token: token,
    });
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") {
      throw new Error(`Reel container ${container.id} ${s.status_code}: ${s.status || ""}`);
    }
    if (Date.now() > deadline) throw new Error(`Reel container ${container.id} not ready after 10 min`);
    await new Promise((r) => setTimeout(r, 10_000));
  }

  const published = await call<{ id: string }>("POST", `${GRAPH}/${igUserId}/media_publish`, {
    creation_id: container.id,
    access_token: token,
  });

  let permalink: string | undefined;
  try {
    permalink = (
      await call<{ permalink: string }>("GET", `${GRAPH}/${published.id}`, { fields: "permalink", access_token: token })
    ).permalink;
  } catch {
    /* permalink is informational */
  }
  return { mediaId: published.id, permalink };
}

export async function commentOnMedia(mediaId: string, token: string, message: string): Promise<string> {
  const r = await call<{ id: string }>("POST", `${GRAPH}/${mediaId}/comments`, { message, access_token: token });
  return r.id;
}
