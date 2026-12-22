#!/usr/bin/env python3
"""Small icon file (2026-12-21). The full Tabler icon font is 0.8 MB; CastSlate uses a small part of it.

Makes vendor/icons/:
  tabler-used-<hash>.woff2   only the icons named anywhere in the app's code
  tabler-<hash>.css          Tabler's own stylesheet, with the font split in two by character:
                             used icons come from the small file; every other icon still comes from the
                             full font on jsdelivr, which a browser downloads only if a page shows one.
So a new icon always works. Run this again after adding icons, to move them into the small file,
then rebuild with build-html.py (it picks up the newest names from vendor/icons/current.txt).

Usage: tools/build-icons.py <tabler-icons.min.css> <tabler-icons.woff2>   (both from the pinned version)
"""
import glob, hashlib, os, re, subprocess, sys
VER = "3.31.0"
CDN = f"https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@{VER}/dist/fonts/tabler-icons"
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
css, font = open(sys.argv[1], encoding="utf-8").read(), sys.argv[2]
assert VER in css[:200]
code = {n: int(h, 16) for n, h in re.findall(r'\.ti-([a-z0-9-]+):before\{content:"\\([0-9a-f]+)"\}', css)}
src = ""
for f in ["swipecast-full.jsx", "castoria.js", "build-html.py", "supabase/functions/events-refresh/index.ts"] + glob.glob(root + "/api/*.js"):
    src += open(os.path.join(root, f), encoding="utf-8").read()
# Any quoted word that is also an icon name counts (names are often passed around as plain strings).
words = set(re.findall(r'["\'`]([a-z][a-z0-9-]*)["\'`]', src)) | set(re.findall(r'\bti-([a-z][a-z0-9-]*)', src))
used = sorted(w for w in words if w in code)
cps = {code[u] for u in used}
rest = sorted(set(code.values()) - cps)
# The space (U+20) must be in the small file's range: browsers take the line height from the first font
# that covers it. Without it icons sat 2 px higher (seen 2026-12-21).
def ranges(v):
    out, v = [], sorted(v)
    a = b = v[0]
    for x in v[1:] + [None]:
        if x is not None and x == b + 1: b = x; continue
        out.append(f"U+{a:x}" + (f"-{b:x}" if b != a else "")); a = b = x
    return ",".join(out)
out = root + "/vendor/icons"; os.makedirs(out, exist_ok=True)
tmp = out + "/tmp.woff2"
subprocess.run([sys.executable, "-m", "fontTools.subset", font, "--unicodes=" + ",".join(f"{c:x}" for c in sorted(cps)),
                "--flavor=woff2", "--layout-features=*", "--hinting", "--notdef-outline", "--output-file=" + tmp], check=True)
for f in glob.glob(out + "/tabler-*"): os.remove(f)
h = lambda b: hashlib.sha256(b).hexdigest()[:8]
fn = f"tabler-used-{h(open(tmp,'rb').read())}.woff2"; os.replace(tmp, f"{out}/{fn}")
face = lambda url, r: f'@font-face{{font-family:"tabler-icons";font-style:normal;font-weight:400;src:{url};unicode-range:{r}}}'
new, n = re.subn(r"@font-face\{[^}]*\}", lambda m: face(f'url("/vendor/icons/{fn}") format("woff2")', ranges(cps | {0x20})) +
                 face(f'url("{CDN}.woff2?v{VER}") format("woff2")', ranges(rest)), css, count=1)
assert n == 1
new = re.sub(r"/\*# sourceMappingURL.*?\*/", "", new)
cn = f"tabler-{h(new.encode())}.css"; open(f"{out}/{cn}", "w", encoding="utf-8").write(new)
open(out + "/current.txt", "w").write(f"{cn}\n{fn}\n")
print(len(used), "icons in the small file:", os.path.getsize(f"{out}/{fn}") // 1024, "KB; the other", len(rest), "still come from the full set")
