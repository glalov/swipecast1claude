"""Tries each key the standby server will use and prints only ok / not ok, never a key.
Nothing is charged or changed, and the one test email goes to Amazon's mailbox simulator."""
import json, os, smtplib, subprocess, urllib.error, urllib.parse, urllib.request
E = os.environ.get
def call(url, data=None, headers=None):
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    try:
        with urllib.request.urlopen(urllib.request.Request(url, body, headers or {}), timeout=20) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        try: return e.code, json.load(e)
        except Exception: return e.code, {}
def show(name, f):
    try: print(f"check {name}: {f()}")
    except Exception as e: print(f"check {name}: not ok ({type(e).__name__})")
def shape(v, prefix):
    if not v: return "missing"
    if v != v.strip(): return "has a space or line break around it"
    return None if v.startswith(prefix) else "does not look like the right kind of key"

def stripe():
    k = E("F_STRIPE_SECRET_KEY", "")
    bad = shape(k, ("sk_live_", "rk_live_"))
    if bad: return "not ok, " + bad
    h = {"Authorization": "Bearer " + k}; out = []
    for p in ("prices", "subscriptions", "customers", "charges", "disputes", "events", "radar/early_fraud_warnings"):
        s, _ = call(f"https://api.stripe.com/v1/{p}?limit=1", headers=h)
        if s != 200: out.append(f"read {p} {s}")
    # Empty requests: Stripe refuses them as incomplete (400) when the key is allowed to do this at all.
    for p in ("checkout/sessions", "billing_portal/sessions", "refunds"):
        s, _ = call(f"https://api.stripe.com/v1/{p}", data={}, headers=h)
        if s != 400: out.append(f"use {p} {s}")
    return "ok" if not out else "not ok, " + ", ".join(out)
def turnstile(var):
    def f():
        k = E(var, "")
        bad = shape(k, "0x4")
        if bad: return "not ok, " + bad
        _, r = call("https://challenges.cloudflare.com/turnstile/v0/siteverify", {"secret": k, "response": "x"})
        codes = r.get("error-codes", [])
        return "ok" if codes == ["invalid-input-response"] else "not ok, " + ",".join(codes)
    return f
def smtp():
    with smtplib.SMTP(E("S_GOTRUE_SMTP_HOST"), 587, timeout=20) as s:
        s.starttls(); s.login(E("S_GOTRUE_SMTP_USER", ""), E("S_GOTRUE_SMTP_PASS", ""))
    return "ok"
def ses():
    env = dict(os.environ, AWS_ACCESS_KEY_ID=E("F_AWS_ACCESS_KEY_ID", ""), AWS_SECRET_ACCESS_KEY=E("F_AWS_SECRET_ACCESS_KEY", ""), AWS_DEFAULT_REGION="us-east-2")
    r = subprocess.run(["aws", "sesv2", "send-email", "--from-email-address", "hello@castslate.com",
        "--destination", "ToAddresses=success@simulator.amazonses.com",
        "--content", json.dumps({"Simple": {"Subject": {"Data": "Key check"}, "Body": {"Text": {"Data": "Key check"}}}})],
        env=env, capture_output=True, text=True, timeout=40)
    if r.returncode == 0: return "ok"
    for w in ("InvalidClientTokenId", "UnrecognizedClient", "SignatureDoesNotMatch", "InvalidSignature", "AccessDenied", "MessageRejected"):
        if w in r.stderr: return "not ok, " + w
    return "not ok"
show("stripe", stripe)
show("robot check sign-in", turnstile("S_GOTRUE_SECURITY_CAPTCHA_SECRET"))
show("robot check privacy form", turnstile("F_TURNSTILE_SECRET_KEY"))
show("email login", smtp)
show("email sending", ses)
print("check two robot keys are different:", "ok" if E("F_TURNSTILE_SECRET_KEY") != E("S_GOTRUE_SECURITY_CAPTCHA_SECRET") else "not ok")
