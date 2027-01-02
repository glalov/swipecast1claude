#!/usr/bin/env python3
"""Points the CastSlate website (pages, app, Worker and api code) at a different backend address.

  python3 -I point-site-at.py <repo dir> <new base url> [--from <old base url>] [--check]

Replaces every use of the old Supabase address with the new one, except the old photo-address
prefix (".../storage/v1/object/public/"), which the site only uses to recognise old photo links
and must stay as it is. The public key (sb_publishable_...) is left alone: the standby's api
gateway accepts it and swaps in its own key, so pages cached in browsers keep working.
--check only reports what would change. Run with --from <standby url> <supabase url> to go back.
Server-side folders (supabase/, tools/, tests/, .github/) are not touched.
"""
import os, re, sys

args = [a for a in sys.argv[1:] if not a.startswith('--')]
check = '--check' in sys.argv
old = 'https://mvqhqbjjvgkftninjcby.supabase.co'
if '--from' in sys.argv:
    old = sys.argv[sys.argv.index('--from') + 1]
    args = [a for a in args if a != old]
repo, new = args[0], args[1].rstrip('/')
SKIP_DIRS = {'.git', 'supabase', 'tools', 'tests', '.github', 'node_modules', 'legal-drafts'}
EXTS = ('.html', '.js', '.jsx', '.mjs', '.jsonc', '.json', '.md', '.txt', '.xml')
pat = re.compile(re.escape(old) + r'(?!/storage/v1/object/public/)')
changed, total = [], 0
for root, dirs, files in os.walk(repo):
    dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
    for f in files:
        if not f.endswith(EXTS):
            continue
        p = os.path.join(root, f)
        try:
            s = open(p, encoding='utf-8').read()
        except (UnicodeDecodeError, OSError):
            continue
        n = len(pat.findall(s))
        if n:
            total += n
            changed.append((os.path.relpath(p, repo), n))
            if not check:
                open(p, 'w', encoding='utf-8').write(pat.sub(new, s))
print(f"{'Would change' if check else 'Changed'} {total} addresses in {len(changed)} files")
left = []
for root, dirs, files in os.walk(repo):
    dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
    for f in files:
        if f.endswith(EXTS):
            try:
                if pat.search(open(os.path.join(root, f), encoding='utf-8').read()):
                    left.append(f)
            except (UnicodeDecodeError, OSError):
                pass
if not check:
    print('Left pointing at the old address:', ', '.join(left) if left else 'none')
    sys.exit(1 if left else 0)
