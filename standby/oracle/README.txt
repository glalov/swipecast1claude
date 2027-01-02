CastSlate standby on a free Oracle Cloud server (2026-12-19)
===========================================================

One Oracle "Always Free" server (Ampere A1: 2 processors, 12 GB, Ubuntu 24.04) runs Supabase's
own open-source parts: its Postgres image (with pg_cron, pg_net and vault), GoTrue (logins),
PostgREST (data), edge-runtime (server functions), Realtime (live updates) and Caddy in front.
Cloudflare sits in front of Caddy at https://api.castslate.com. Cost: $0.

Nobody logs in to the server. It looks after itself:
- setup.sh         first boot (pasted as the cloud-init script): installs everything, makes all
                   passwords and keys on the server, closes the web port to everyone but
                   Cloudflare, turns on nightly security updates, starts the timers.
- sync.sh          every 5 minutes: takes the newest code from this branch, unpacks keys sent to
                   it, rebuilds the server functions if they changed, keeps the services up, and
                   writes https://api.castslate.com/.standby/status.json (no secrets).
- copy-db.sh       nightly at 3:30 AM New York: copies the live database (read-only login), or
                   the newest R2 backup if Supabase can't be reached; checks every table's rows;
                   switches every timed job OFF so the standby never emails members.
- MODE             "standby" until "apply". Changing it to "live" (a commit) makes sync.sh run
                   go-live.sql, switch on email/Google/payment keys, and stop the nightly copy.

Keys from other services reach the server without anyone seeing them: the server publishes its
public key at /.standby/vm-public.pem; that file is committed here as vm-public.pem; the
"Standby keys" workflow (.github/workflows/standby-secrets.yml) packs the repository secrets,
encrypts them to that key and commits only the ciphertext (secrets/bundle.enc). Only the server
can open it. To send keys again after adding secrets, change secrets-request.txt.

Making the server (owner, once, in the Oracle console)
-----------------------------------------------------
1. Networking > Virtual cloud networks > Start VCN Wizard > "Create VCN with Internet
   Connectivity" > name castslate > Create.
2. In that VCN: Security Lists > Default Security List > Add Ingress Rules:
   Source CIDR 0.0.0.0/0, IP Protocol TCP, Destination Port Range 443. (The server itself only
   lets Cloudflare through.)
3. Compute > Instances > Create instance:
   - Name: castslate-standby
   - Image: Canonical Ubuntu 24.04 (not Oracle Linux)
   - Shape: Ampere > VM.Standard.A1.Flex, 2 OCPUs, 12 GB memory
   - Networking: the castslate VCN, public subnet, "Assign a public IPv4 address" on
   - SSH keys: "No SSH keys"
   - Advanced options > Management > "Paste cloud-init script": the whole of setup.sh
     (https://raw.githubusercontent.com/glalov/swipecast1claude/standby/neon-cloudflare/standby/oracle/setup.sh)
   - Create. If Oracle says "Out of capacity", try again later; it's common for free servers.
4. Send the server's Public IPv4 address (shown on the instance page; not a secret).

Then (Claude): api.castslate.com DNS record (proxied) -> that address; commit vm-public.pem;
the workflow sends the keys; the first copy runs; check status.json.

Rehearsed in Docker on 2026-12-19 with the live schema: copy-db.sh's restore path loads every
table with no errors, after-restore.sql switches timed jobs off, the real site logs in, browses,
applies and messages through Caddy, and go-live.sql repoints the 28 database functions that
call the old address and swaps Supabase's keys written in 10 of them. Realtime couldn't start on
the rehearsal machine (no IPv6 there); it is checked on the real server.
