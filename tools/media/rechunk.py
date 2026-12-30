#!/usr/bin/env python3
"""Re-index an MP4 so it can start playing after a few KB instead of about 1 MB. No re-encoding: every
picture byte stays the same, only the file's index changes.

Why (2026-12-30): ffmpeg writes a video without sound as a few very large "chunks" (about 1 MB each, a small
file is one single chunk). Safari's video player only plays a chunk once ALL of it has arrived, so on iPhone the
homepage film stood still until 1 MB was in, and a small slow-line copy until the whole file was in. Chrome does
not care. This rewrites the index (stsc + stco) as one chunk per N frames (default 12, about half a second).

  python3 tools/media/rechunk.py IN.mp4 OUT.mp4 [frames per chunk]

Works on the site's own clips: one H.264/H.265 video track, no sound, index at the front (+faststart).
Run it as the LAST step on every new homepage clip."""
import struct, sys, hashlib

CONT = (b'moov', b'trak', b'mdia', b'minf', b'stbl')

def parse(b, o, e):
    out = []
    while o + 8 <= e:
        s, t = struct.unpack('>I4s', b[o:o + 8])
        if s == 1: raise SystemExit('64-bit index: not needed, Apple-made files already have one-second blocks')
        if s == 0: s = e - o
        out.append((t, parse(b, o + 8, o + s) if t in CONT else b[o + 8:o + s], o))
        o += s
    return out

def build(tree):
    r = b''
    for t, v, _ in tree:
        c = build(v) if isinstance(v, list) else v
        r += struct.pack('>I4s', len(c) + 8, t) + c
    return r

def find(tree, *path):
    for t, v, _ in tree:
        if t == path[0]: return find(v, *path[1:]) if len(path) > 1 else v
    raise SystemExit('missing ' + repr(path))

STBL = (b'moov', b'trak', b'mdia', b'minf', b'stbl')

def tables(tree):
    st = lambda n: find(tree, *STBL, n)
    sz = st(b'stsz'); fixed, n = struct.unpack('>II', sz[4:12])
    sizes = [fixed] * n if fixed else list(struct.unpack('>%dI' % n, sz[12:12 + 4 * n]))
    co = st(b'stco'); nc = struct.unpack('>I', co[4:8])[0]; chunks = struct.unpack('>%dI' % nc, co[8:8 + 4 * nc])
    sc = st(b'stsc'); k = struct.unpack('>I', sc[4:8])[0]; runs = [struct.unpack('>3I', sc[8 + 12 * i:20 + 12 * i]) for i in range(k)]
    pos, i = [], 0
    for c in range(nc):
        per = [r[1] for r in runs if r[0] <= c + 1][-1]
        o = chunks[c]
        for _ in range(per):
            pos.append(o); o += sizes[i]; i += 1
    if i != n: raise SystemExit('index does not add up')
    return sizes, pos

def frames(b, tree):
    sizes, pos = tables(tree); h = hashlib.sha256()
    for s, p in zip(sizes, pos): h.update(b[p:p + s])
    return h.hexdigest(), len(sizes)

def rechunk(b, per=12):
    tree = parse(b, 0, len(b))
    kinds = [t for t, _, _ in tree]
    if sum(1 for t, _, _ in find(tree, b'moov') if t == b'trak') != 1: raise SystemExit('more than one track')
    if kinds.index(b'moov') > kinds.index(b'mdat'): raise SystemExit('index is at the end: run ffmpeg -c copy -movflags +faststart first')
    sizes, pos = tables(tree)
    if any(pos[i] + sizes[i] != pos[i + 1] for i in range(len(pos) - 1)): raise SystemExit('frames are not stored one after another')
    n = len(sizes); full, rest = divmod(n, per)
    runs = ([(1, per, 1)] if full else []) + ([(full + 1, rest, 1)] if rest else [])
    starts = [pos[i] for i in range(0, n, per)]
    def with_shift(d):
        def walk(tr):
            o = []
            for t, v, p in tr:
                if t == b'stsc': v = struct.pack('>II', 0, len(runs)) + b''.join(struct.pack('>3I', *r) for r in runs)
                elif t == b'stco': v = struct.pack('>II', 0, len(starts)) + b''.join(struct.pack('>I', s + d) for s in starts)
                elif isinstance(v, list): v = walk(v)
                o.append((t, v, p))
            return o
        return build(walk(tree))
    out = with_shift(len(with_shift(0)) - len(b))
    a, c = frames(b, tree), frames(out, parse(out, 0, len(out)))
    if a != c: raise SystemExit('check failed: the frames differ')
    return out

if __name__ == '__main__':
    if len(sys.argv) < 3: raise SystemExit(__doc__)
    src = open(sys.argv[1], 'rb').read()
    out = rechunk(src, int(sys.argv[3]) if len(sys.argv) > 3 else 12)
    open(sys.argv[2], 'wb').write(out)
    print('%s: %d -> %d bytes, frames identical' % (sys.argv[2], len(src), len(out)))
