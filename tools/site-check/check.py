#!/usr/bin/env python3
"""CastSlate site check (run every 15 minutes by .github/workflows/site-check.yml).

Checks, in plain requests (no JavaScript runs, so no page views, pixels or media beacons):
  Website       the homepage loads and links app.js; app.js loads
  Casting pages sitemap.xml, one casting page from it, the castings list (/api/castings-feed)
  Photos        one casting photo on media.castslate.com (taken from the castings list)
  Sign-in       our server's sign-in (auth health) and the database (one tiny read)
Anything that fails gets a second try a minute later; only a problem that is still there counts.

Writes the result as JSON (--out) for the workflow, prints a short report, and exits
0 when everything works, 1 when something is down.
  python3 tools/site-check/check.py --out result.json
  python3 tools/site-check/check.py --practice     # pretends the website is down (alarm test)
"""
import argparse, datetime, json, os, re, socket, sys, time, urllib.error, urllib.request

SITE = "https://www.castslate.com"
SUPABASE = "https://api.castslate.com"  # our own server since 2026-12-31; the name is kept from before
UA = "Mozilla/5.0 (compatible; CastSlate-site-check/1.0; +https://www.castslate.com)"
TIMEOUT = 25

UNDO = ("If Cloudflare is having trouble (see https://www.cloudflarestatus.com), you can put the site "
        "back on Vercel: Cloudflare dashboard > castslate.com > DNS > Records. Edit the 'www' record and "
        "the 'castslate.com' record, switch Proxy status to 'DNS only', and Save. This only works while "
        "both domains are still added on Vercel.")
AREAS = {
    "website": ("Website down", UNDO),
    "castings": ("Casting pages down",
                 "This is the part of the site that runs code on Cloudflare. If a deploy just went out, "
                 "it may be the cause. " + UNDO),
    "photos": ("Photos not loading",
               "Photos and videos live on Cloudflare R2 (media.castslate.com). Check "
               "https://www.cloudflarestatus.com. Moving the website to Vercel would not help here."),
    "signin": ("Sign-in or database down",
               "CastSlate's own server on Amazon is not answering. Ask Claude to check api.castslate.com. Moving the website "
               "would not help here."),
}


def fetch(url, headers=None, limit=65536):
    """Returns (status, headers, first `limit` bytes) or (None, None, error text)."""
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Cache-Control": "no-cache", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, r.headers, r.read(limit)
    except urllib.error.HTTPError as e:
        return e.code, e.headers, b""
    except (socket.timeout, TimeoutError):
        return None, None, f"no answer within {TIMEOUT} s"
    except urllib.error.URLError as e:
        reason = e.reason
        if isinstance(reason, (socket.timeout, TimeoutError)):
            return None, None, f"no answer within {TIMEOUT} s"
        return None, None, f"could not connect ({reason})"
    except Exception as e:  # noqa: BLE001 - any other network error is a failed check
        return None, None, f"could not connect ({e})"


class Checker:
    def __init__(self, repo_root):
        self.repo_root = repo_root
        self.home_html = ""
        self.casting_url = None
        self.photo_url = None
        self.key = None

    def _status(self, name, status, err):
        return f"answered {status}" if status is not None else err

    # Each check returns None when fine, or a short reason.
    def homepage(self):
        status, _, body = fetch(SITE + "/", limit=600000)
        if status != 200:
            return self._status("homepage", status, body)
        self.home_html = body.decode("utf-8", "replace")
        if "app.js" not in self.home_html:
            return "the homepage loaded but does not link app.js (broken build?)"
        return None

    def appjs(self):
        if not self.home_html:
            return "not checked (needs the homepage)"
        # The homepage loads app.js from a script list ("/app.js?v=<build stamp>"), not a src= tag.
        m = re.search(r'["\'](/app\.js(?:\?v=[A-Za-z0-9_-]+)?)["\']', self.home_html)
        if not m:
            return "app.js link not found on the homepage"
        status, hdr, body = fetch(SITE + m.group(1))
        if status != 200:
            return self._status("app.js", status, body)
        size = int(hdr.get("Content-Length") or 0) or len(body)
        if size < 50000:
            return f"app.js is only {size} bytes (broken build?)"
        return None

    def sitemap(self):
        status, _, body = fetch(SITE + "/sitemap.xml", limit=2000000)
        if status != 200:
            return self._status("sitemap", status, body)
        m = re.search(rb"<loc>(https://www\.castslate\.com/casting/[^<]+)</loc>", body)
        if not m:
            return "sitemap.xml has no casting pages in it"
        self.casting_url = m.group(1).decode()
        return None

    def casting_page(self):
        if not self.casting_url:
            return "not checked (needs sitemap.xml)"
        status, _, body = fetch(self.casting_url)
        if status != 200:
            return self._status("casting page", status, body)
        if b"<html" not in body[:4000].lower():
            return "a casting page answered but is not a web page"
        return None

    def castings_list(self):
        status, _, body = fetch(SITE + "/api/castings-feed", limit=20000000)
        if status != 200:
            return self._status("castings list", status, body)
        try:
            rows = json.loads(body)
        except ValueError:
            return "the castings list is not readable (cut off or not JSON)"
        if not isinstance(rows, list) or not rows:
            return "the castings list is empty"
        m = re.search(r'https://media\.castslate\.com/[^"\\\s]+\.(?:jpe?g|png|webp)', json.dumps(rows))
        self.photo_url = m.group(0) if m else None
        return None

    def photo(self):
        if not self.photo_url:
            return None  # no casting has a photo right now; nothing to test
        status, hdr, body = fetch(self.photo_url, headers={"Range": "bytes=0-2047"}, limit=4096)
        if status not in (200, 206):
            return self._status("photo", status, body)
        if not (hdr.get("Content-Type") or "").startswith("image/"):
            return f"a photo answered as {hdr.get('Content-Type')!r}, not an image"
        return None

    def _supabase_key(self):
        if self.key:
            return self.key
        for html in (self.home_html, self._local_index()):
            m = re.search(r"sb_publishable_[A-Za-z0-9_-]+", html or "")
            if m:
                self.key = m.group(0)
                return self.key
        return None

    def _local_index(self):
        try:
            with open(os.path.join(self.repo_root, "index.html"), encoding="utf-8", errors="replace") as f:
                return f.read()
        except OSError:
            return ""

    def auth(self):
        key = self._supabase_key()
        if not key:
            return "not checked (the site's public key was not found)"
        status, _, body = fetch(SUPABASE + "/auth/v1/health", headers={"apikey": key})
        return None if status == 200 else self._status("sign-in", status, body)

    def database(self):
        key = self._supabase_key()
        if not key:
            return "not checked (the site's public key was not found)"
        status, _, body = fetch(SUPABASE + "/rest/v1/castings?select=id&limit=1",
                                headers={"apikey": key, "Authorization": "Bearer " + key})
        return None if status == 200 else self._status("database", status, body)


CHECKS = [  # (area, name, method); order matters: later checks use what earlier ones found
    ("website", "Homepage", "homepage"),
    ("website", "app.js", "appjs"),
    ("castings", "sitemap.xml", "sitemap"),
    ("castings", "A casting page", "casting_page"),
    ("castings", "Castings list", "castings_list"),
    ("photos", "A casting photo", "photo"),
    ("signin", "Sign-in", "auth"),
    ("signin", "Database", "database"),
]


def run(retry_wait, practice, repo_root):
    c = Checker(repo_root)
    results = {}
    for area, name, meth in CHECKS:
        results[name] = (area, getattr(c, meth)())
    failed = [n for n, (_, why) in results.items() if why]
    if failed and retry_wait > 0:
        print(f"{len(failed)} check(s) failed; trying them again in {retry_wait} s")
        time.sleep(retry_wait)
        for area, name, meth in CHECKS:
            if name in failed:
                results[name] = (area, getattr(c, meth)())
    checks = [{"area": a, "name": n, "ok": not why, "detail": why or ""} for n, (a, why) in results.items()]
    if practice:
        checks.insert(0, {"area": "website", "name": "Practice alarm", "ok": False,
                          "detail": "PRACTICE ALARM, the site is fine. This only tests the alarm email."})
    areas = []
    for key, (title, advice) in AREAS.items():
        bad = [x for x in checks if x["area"] == key and not x["ok"]]
        areas.append({"area": key, "title": title, "ok": not bad, "advice": advice,
                      "detail": "; ".join(f"{x['name']}: {x['detail']}" for x in bad)})
    return {
        "when": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M"),
        "ok": all(x["ok"] for x in checks),
        "practice": practice,
        "checks": checks,
        "areas": areas,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", help="write the result JSON here")
    ap.add_argument("--retry-wait", type=int, default=60, help="seconds before the second try")
    ap.add_argument("--practice", action="store_true", help="pretend the website is down")
    args = ap.parse_args()
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    r = run(args.retry_wait, args.practice, repo_root)
    for x in r["checks"]:
        print(("OK      " if x["ok"] else "FAILED  ") + x["name"] + ("" if x["ok"] else ": " + x["detail"]))
    print("Everything works." if r["ok"] else "Something is down.")
    if args.out:
        with open(args.out, "w") as f:
            json.dump(r, f, indent=2)
    sys.exit(0 if r["ok"] else 1)


if __name__ == "__main__":
    main()
