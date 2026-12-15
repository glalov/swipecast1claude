// CastSlate file storage on Cloudflare R2, for edge functions (moved from Supabase Storage, 2026-12).
// Same layout as the site's api/_lib/r2.js: one bucket, the old Supabase bucket name as the first
// folder, the old path unchanged. Public link: https://media.castslate.com/<folder>/<path>.
//
// Needs two Edge Function secrets (Supabase dashboard > Edge Functions > Secrets), the same values
// as in Vercel: R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY. Account ID and bucket have defaults.
import { PutObjectCommand, S3Client } from "npm:@aws-sdk/client-s3@3.1190.0";

const ACCOUNT_ID = Deno.env.get("R2_ACCOUNT_ID") || "97d0d3766d32ac099d7f5c45d7c4fc6f";
const BUCKET = Deno.env.get("R2_BUCKET") || "castslate-media";
export const MEDIA_ORIGIN = (Deno.env.get("R2_PUBLIC_URL") || "https://media.castslate.com").replace(/\/+$/, "");

let client: S3Client | null = null;
function r2(): S3Client {
  if (client) return client;
  const accessKeyId = Deno.env.get("R2_ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get("R2_SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey) throw new Error("R2 keys are not set (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)");
  client = new S3Client({
    region: "auto",
    endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId, secretAccessKey },
  });
  return client;
}

// Same encoding Supabase's getPublicUrl used (encodeURI).
export const mediaUrl = (folder: string, path: string) => encodeURI(`${MEDIA_ORIGIN}/${folder}/${path}`);

// Stores one file and returns its public link. Overwrites an existing file at the same path.
export async function r2Put(
  folder: string, path: string, body: Uint8Array | Blob, contentType: string, cacheControl = "max-age=3600",
): Promise<string> {
  const bytes = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body;
  await r2().send(new PutObjectCommand({
    Bucket: BUCKET, Key: `${folder}/${path}`, Body: bytes, ContentType: contentType,
    ContentLength: bytes.byteLength, CacheControl: cacheControl,
  }));
  return mediaUrl(folder, path);
}
