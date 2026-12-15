CastSlate file storage on Cloudflare R2 (written 2026-12-15)
===========================================================

Supabase keeps auth and the database. Files (headshots, reels, talent media, casting/class/news
images, booking uploads, verification documents) live in ONE R2 bucket, castslate-media, under the
old bucket name as a folder:

    Supabase  <bucket>/<path>              ->  R2  castslate-media/<bucket>/<path>
    public link  https://media.castslate.com/<bucket>/<path>

booking-uploads/ and casting-verification/ are private. They are only reached through short-lived
signed links from /api/storage, never through media.castslate.com (a Cloudflare WAF rule blocks those
two folders on that domain).

Nothing in Supabase Storage is deleted by any of this. Deleting the old files waits for the owner's
go-ahead after a few days live. The owner changes the Supabase plan themselves.


STATUS: LIVE since 2026-12-15 (~14:08 UTC site, ~14:40 UTC edge functions, ~14:55 UTC links)
--------------------------------------------------------------------------------------------
- Site commit a593b388 (stamp app.js?v=20261215-130252). Edge functions phone-upload v17,
  send-notification-email v106, events-refresh v35 = one-line wrappers pinned to a593b388.
- "Copy files to R2" runs #2 and #3: ALL BUCKETS MATCH (every Supabase file on R2, same size and
  content type). 27 sample files (incl. 100 MB videos) compared byte for byte: identical.
  The copy step itself reports "NotImplemented" for ~44 big files every run (rclone trying a
  metadata update R2 doesn't support); the files are there and match. Expected; the Verify step is
  what counts.
- url-rewrite.sql ran for real: 3,156 rows backed up into public._backup_r2_*_20261215 (RLS on, no
  API access) and rewritten; 0 old links left; triggers all back on; email-photo trigger on Cloudflare.
- Checked live: upload/view/delete via /api/storage, folder rules (403/415/400/401), private
  booking file blocked publicly and opened by admin signed link, phone QR upload, profile photos +
  reel, casting image, class posters, on desktop Chrome and iPhone (WebKit).
- GitHub secrets SUPABASE_S3_KEY_ID / SUPABASE_S3_SECRET were added 12-15 (Supabase > Storage > S3
  > access key "github-r2-copy"). The weekly backup did NOT have them before.

DELETING THE SUPABASE COPIES: owner's OK 2026-12-15 ("Dec 18, after a check"). The workflow
"Delete old Supabase Storage copies" (.github/workflows/supabase-storage-cleanup.yml) runs by itself
on 2026-12-18 15:17 UTC: copy stragglers, check every file is on R2, check a sample opens at
media.castslate.com, and only then delete. Any failed check stops it (nothing deleted) and opens a
GitHub issue. The weekly backup no longer falls back to Supabase Storage.
The steps it automates:
- Run "Copy files to R2" once more (catches anything a browser left open on the old site uploaded).
- If any stored link still starts with the Supabase prefix, rewrite just those rows (the full
  url-rewrite.sql can't run twice: its backup tables already exist).
- Optionally a full byte-for-byte check: rclone check sb:<bucket> r2:castslate-media/<bucket>
  --one-way --download (downloads ~7 GB on each side; fine on GitHub Actions).
- Then the "github-r2-copy" Supabase S3 key can be deleted too.


WHERE THE CODE IS
-----------------
api/_lib/r2.js              server-side R2 module (S3 client, presigned upload/download, delete, link helpers)
api/storage.js              POST /api/storage: upload | sign | remove; checks the Supabase login and the
                            same rules the old Storage policies had (own folder, admin-only folders,
                            size and type limits)
api/_vendor/aws-s3.cjs      AWS SDK v3 (client-s3 + s3-request-presigner 3.1190.0) bundled into one file
swipecast-full.jsx          csStorage.from(bucket) replaces window.sb.storage.from(bucket) everywhere
                            (same upload/getPublicUrl/remove/createSignedUrl shape); sbImg/csThumb map any
                            old Supabase link to media.castslate.com; CsFileImg/CsFileLink sign private files
vercel.json                 media.castslate.com allowed for /_vercel/image resizing
supabase/functions/_shared/r2.ts             R2 upload for edge functions
supabase/functions/phone-upload              uploads to R2 (talent-media)
supabase/functions/events-refresh            event images to R2 (news-media)
supabase/functions/send-notification-email   decision-email photo = Cloudflare crop of the R2 file
.github/workflows/weekly-backup.yml          mirrors R2 to the AWS backup when the R2 secrets exist
.github/workflows/r2-copy.yml  "Copy files to R2": the copy + check, run by hand on GitHub (fast, and it
                            uses the Supabase Storage key GitHub already has for the weekly backup)
tools/r2/copy.mjs           the same copy + check from this Mac instead (needs .env.local; optional)
tools/r2/url-rewrite.sql    backs up and rewrites every stored file link, swaps the email-photo trigger
tools/r2/url-rewrite-undo.sql  puts the old links back from those backups


KEYS (never paste them into a chat)
-----------------------------------
R2 API token (Object Read & Write on castslate-media): R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
  - Vercel project env (Production)                          already added
  - GitHub repo > Settings > Secrets and variables > Actions for the copy job and the weekly backup
  - Supabase dashboard > Edge Functions > Secrets            for phone-upload / events-refresh
  - only to run copy.mjs on this Mac: swipecast claude/.env.local (git-ignored), plus
    SUPABASE_SERVICE_ROLE_KEY. Not needed when the copy runs on GitHub.


GO-LIVE ORDER
-------------
 0. Cloudflare shows castslate.com "Active" and R2 > castslate-media > Custom Domains shows
    media.castslate.com "Active".
 1. Cloudflare, castslate.com zone:
    - Security > WAF > Custom rules: Block when
        (http.host eq "media.castslate.com" and (starts_with(http.request.uri.path, "/booking-uploads/")
         or starts_with(http.request.uri.path, "/casting-verification/")))
    - Images > Transformations: enable for the zone (source: media.castslate.com).
 2. Push .github/workflows/r2-copy.yml and tools/r2/ ONLY (the site is unchanged by this), then
    GitHub > Actions > "Copy files to R2" > Run workflow. It must end with "ALL BUCKETS MATCH".
    (Or: node tools/r2/copy.mjs on this Mac.)
 3. Supabase function secrets (see KEYS).
 4. Commit and push the site. Once Vercel is live (check the app.js?v= stamp), every image is loaded
    from media.castslate.com, which is why step 2 comes first.
 5. Deploy phone-upload, events-refresh and send-notification-email as the usual one-line wrappers
    pinned to the new commit, same verify_jwt as before; probe each.
 6. Run "Copy files to R2" again: picks up anything uploaded to Supabase between steps 2 and 4.
 7. Run tools/r2/url-rewrite.sql (one atomic statement). To rehearse first, set dry_run := true:
    it does everything, reports the counts, then rolls back. Rehearsed on live data 2026-12-15
    (applications 1884, profiles 1158, profile_media 50, phone_upload_files 19, ... 29 triggers
    paused and restored), plus a rewrite-then-undo round trip with 0 differences.
 8. Check on the live site, desktop and phone: upload and view a headshot, reel, talent photo and
    video, class image, booking upload (admin view), casting image, phone QR upload.
 9. A few days later: the owner decides about deleting the Supabase copies and changes the plan.


ROLLBACK
--------
Revert the site commit and push; redeploy the three edge functions pinned to their previous commits
(events-refresh 5c067227, send-notification-email e3110a34, phone-upload = its pre-R2 source, i.e. a
wrapper pinned to decda825, whose phone-upload/index.ts is the old Supabase Storage version); run
tools/r2/url-rewrite-undo.sql (only restores columns nobody changed since). Files uploaded after
go-live exist only on R2. Copy them back before switching off R2.


REBUILDING api/_vendor/aws-s3.cjs
---------------------------------
In an empty folder outside the repo:
    npm init -y
    npm install @aws-sdk/client-s3@3.1190.0 @aws-sdk/s3-request-presigner@3.1190.0 esbuild@0.28.2
    cp "<repo>/tools/r2/bundle-entry.js" entry.js
    npx esbuild entry.js --bundle --platform=node --format=cjs --minify --outfile=aws-s3.cjs
Put the 3-line licence header back on top, copy it to api/_vendor/aws-s3.cjs, then:
    node -e "console.log(require('./api/_vendor/aws-s3.cjs').VERSION)"
Keep requestChecksumCalculation/responseChecksumValidation = "WHEN_REQUIRED" and forcePathStyle in
every S3Client: newer SDKs otherwise add a CRC32 checksum that breaks browser uploads to R2.
