#!/usr/bin/env python3
"""
make-welcome-backgrounds.py — render the backdrops behind the two welcome emails.

    python3 tools/make-welcome-backgrounds.py

Writes email/backgrounds/*.jpg. Approved 2026-09-22:
  welcome-free-gels.jpg          "Stage gels" (day)   behind newActorWelcomeHtml
  welcome-premium-projector.jpg  "Projector beam"     behind premiumWelcomeHtml
  confirm-signup-door.jpg        "Open door" (2026-09-25) behind the Supabase confirm-signup template
  welcome-cd-midnight.jpg        "Midnight & Gold" (2026-09-26) behind cdWelcomeHtml (casting directors)
  confirm-signup-cd-sapphire.jpg "Sapphire & Silver" (2026-09-26) behind the CASTING-DIRECTOR branch of confirm-signup

HOW THEY ARE USED. Each image is the background of the outermost table of its
email, anchored centre-top, no-repeat, on the usual cream (CS_CREAM). The card
is 600px wide and centred, so on desktop the image shows on both sides of it;
on a phone only the gutter shows. The fallback colour is cream, so a client
that drops background images (Outlook on Windows) shows the old flat cream.

THE FADE. Every image fades to exactly CS_CREAM a little above where its card
ends, so the shared footer ("footer A") still sits on plain cream and never
needs a dark variant. The fade points below are measured card bottoms at
desktop width (free 1417px, premium 2883px, both including the 40px top
padding). If either email gains or loses a section, re-measure the card and
move FADE_START / FADE_END, or the colour will stop short of the card bottom
or run into the footer.

WIDTH. 2400px wide so a 1920px desktop never reaches the edge; the outer
160px on each side also fade to cream, so a wider screen meets cream rather
than a hard edge.
"""
import os
import random
from PIL import Image, ImageChops, ImageDraw, ImageFilter

OUT = os.path.join(os.path.dirname(__file__), "..", "email", "backgrounds")
W = 2400
CREAM = (243, 238, 230)          # CS_CREAM #F3EEE6 — the fade target

FREE    = dict(H=1500, FADE_START=950,  FADE_END=1420)
PREMIUM = dict(H=2950, FADE_START=2300, FADE_END=2870)
# Confirm-signup (Supabase auth template, supabase/email-templates/confirm-signup.html).
# Card bottom measured at 919px on desktop (2026-09-25).
CONFIRM = dict(H=1140, FADE_START=550, FADE_END=920)
# Casting-director welcome. Card bottom measured at 1363px on desktop (2026-09-26).
CD = dict(H=1450, FADE_START=880, FADE_END=1360)
# Confirm-signup, casting-director branch — same card as CONFIRM (measured 2026-09-26).
CONFIRM_CD = dict(H=1140, FADE_START=550, FADE_END=920)

# First-submission email. Card bottom about 1316px on desktop (2026-12-22).
FIRST_SUB = dict(H=1500, FADE_START=930, FADE_END=1360)
FIRST_SUB_REM = dict(H=1500, FADE_START=930, FADE_END=1330)   # day-10 reminder, card bottom 1292px


def fade_mask(H, f0, f1, edge=160):
    """Opaque above f0, smoothstep to clear at f1; side edges fade too."""
    col = []
    for y in range(H):
        if y <= f0:
            a = 1.0
        elif y >= f1:
            a = 0.0
        else:
            t = (y - f0) / (f1 - f0)
            a = 1 - t * t * (3 - 2 * t)
        col.append(int(255 * a))
    row = [int(255 * min(1.0, min(x, W - 1 - x) / edge)) for x in range(W)]
    c = Image.new("L", (1, H)); c.putdata(col); c = c.resize((W, H))
    r = Image.new("L", (W, 1)); r.putdata(row); r = r.resize((W, H))
    return ImageChops.multiply(c, r)


def save(img, name, spec):
    out = Image.composite(img, Image.new("RGB", img.size, CREAM),
                          fade_mask(spec["H"], spec["FADE_START"], spec["FADE_END"]))
    path = os.path.normpath(os.path.join(OUT, name))
    out.save(path, quality=78, optimize=True, progressive=True)
    print(f"{name:34} {os.path.getsize(path)//1024:4} KB  {out.size}")


def stage_gels(spec, base, blobs):
    """Soft washes of lighting-gel colour. Drawn at 1/8 scale and blurred,
    so the result is a colour field with no edges."""
    H, s = spec["H"], 8
    c = Image.new("RGB", (W // s, H // s), base)
    for cx, cy, rx, ry, col, a in blobs:
        m = Image.new("L", c.size, 0)
        ImageDraw.Draw(m).ellipse([(cx - rx) / s, (cy - ry) / s, (cx + rx) / s, (cy + ry) / s],
                                  fill=int(255 * a))
        c = Image.composite(Image.new("RGB", c.size, col), c, m.filter(ImageFilter.GaussianBlur(28)))
    return c.filter(ImageFilter.GaussianBlur(6)).resize((W, H), Image.BICUBIC)


def projector_beam(spec, top, bottom, beam, beam_alpha, dust):
    """A dark room with one warm cone of light from above the card, plus a
    few dust motes caught in it. The card covers the beam's core, so what
    shows is the light spilling past its edges."""
    H, s = spec["H"], 4
    w, h = W // s, H // s
    grad = Image.new("RGB", (1, h))
    grad.putdata([tuple(int(top[i] + (bottom[i] - top[i]) * y / h) for i in range(3)) for y in range(h)])
    c = grad.resize((w, h))
    m = Image.new("L", (w, h), 0)
    sx = W / 2 / s
    ImageDraw.Draw(m).polygon([(sx - 18, -40), (sx + 18, -40), (sx + 190, 375), (sx - 190, 375)],
                              fill=int(255 * beam_alpha))
    m = m.filter(ImageFilter.GaussianBlur(48))
    hot = Image.new("L", (w, h), 0)
    ImageDraw.Draw(hot).ellipse([sx - 90, -80, sx + 90, 70], fill=255)
    m = ImageChops.lighter(m, hot.filter(ImageFilter.GaussianBlur(30)))
    c = Image.composite(Image.new("RGB", (w, h), beam), c, m).resize((W, H), Image.BICUBIC)
    random.seed(7)                     # fixed, so a re-run gives the same motes
    dm = Image.new("L", (W, H), 0)
    dd = ImageDraw.Draw(dm)
    for _ in range(dust):
        y = random.uniform(40, 1400)
        half = 36 + (760 - 36) * y / 1500
        x = W / 2 + random.uniform(-half, half) * 0.85
        r = random.choice((1, 1, 1.5, 2))
        dd.ellipse([x - r, y - r, x + r, y + r], fill=random.randint(60, 150))
    return Image.composite(Image.new("RGB", (W, H), (255, 236, 205)), c,
                           dm.filter(ImageFilter.GaussianBlur(0.8)))


def midnight(spec, stops, glow, glow_alpha):
    """Awards-night: near-black at the top warming down to cream, with one soft
    gold glow behind the masthead. Vertical colour stops are (y, rgb)."""
    H, s = spec["H"], 4
    w, h = W // s, H // s
    col = []
    for y in range(h):
        Y = y * s
        for (y0, c0), (y1, c1) in zip(stops, stops[1:]):
            if y0 <= Y <= y1:
                t = (Y - y0) / max(1, y1 - y0)
                t = t * t * (3 - 2 * t)
                col.append(tuple(int(c0[i] + (c1[i] - c0[i]) * t) for i in range(3)))
                break
        else:
            col.append(stops[-1][1])
    grad = Image.new("RGB", (1, h)); grad.putdata(col); c = grad.resize((w, h))
    m = Image.new("L", (w, h), 0)
    sx = W / 2 / s
    ImageDraw.Draw(m).ellipse([sx - 220, -110, sx + 220, 110], fill=int(255 * glow_alpha))
    m = m.filter(ImageFilter.GaussianBlur(60))
    return Image.composite(Image.new("RGB", (w, h), glow), c, m).resize((W, H), Image.BICUBIC)


def main():
    os.makedirs(OUT, exist_ok=True)
    # Free: daytime gels — terracotta, honey, soft teal, a touch of plum.
    save(stage_gels(FREE, (246, 236, 226), [
        (620, 260, 620, 420, (214, 120, 86), 0.85),
        (1820, 300, 640, 440, (234, 192, 128), 0.90),
        (480, 1000, 560, 420, (111, 168, 156), 0.70),
        (1900, 1050, 520, 400, (176, 122, 160), 0.55),
        (1200, 650, 420, 300, (240, 205, 170), 0.60),
    ]), "welcome-free-gels.jpg", FREE)
    # Premium: near-black screening room, gold beam.
    save(projector_beam(PREMIUM, (16, 14, 22), (30, 24, 30), (250, 212, 140), 0.38, 420),
         "welcome-premium-projector.jpg", PREMIUM)
    # Confirm signup: "Open door" (approved 2026-09-25, demo B) — peach gels
    # with one sea-glass teal wash, to sit behind the soft-teal masthead.
    save(stage_gels(CONFIRM, (248, 236, 224), [
        (620, 250, 640, 420, (244, 170, 128), 0.80),
        (1820, 280, 640, 440, (122, 178, 164), 0.55),
        (480, 920, 560, 400, (248, 200, 150), 0.70),
        (1900, 960, 520, 380, (236, 168, 150), 0.55),
        (1200, 620, 420, 300, (250, 220, 190), 0.55),
    ]), "confirm-signup-door.jpg", CONFIRM)
    # Casting-director welcome: "Midnight & Gold Foil" (approved 2026-09-26).
    save(midnight(CD, [(0, (18, 20, 34)), (300, (30, 33, 54)), (540, (62, 65, 92)),
                       (760, (168, 165, 170)), (930, (232, 226, 215)), (1040, CREAM)],
                  (222, 182, 96), 0.32),
         "welcome-cd-midnight.jpg", CD)
    # Confirm signup, casting directors: "Sapphire & Silver" (approved 2026-09-26,
    # demo 3, La La Land) — twilight blue gels with one soft dusk-pink wash.
    save(stage_gels(CONFIRM_CD, (232, 236, 244), [
        (620, 250, 640, 420, (86, 128, 196), 0.62),
        (1820, 280, 640, 440, (214, 168, 196), 0.55),
        (480, 920, 560, 400, (150, 176, 220), 0.60),
        (1900, 960, 520, 380, (120, 140, 190), 0.45),
        (1200, 620, 420, 300, (226, 222, 236), 0.55),
    ]), "confirm-signup-cd-sapphire.jpg", CONFIRM_CD)

    # First-submission email: "Golden hour" (approved 2026-12-22, A Star Is Born).
    save(stage_gels(FIRST_SUB, (247, 234, 222), [
        (560, 240, 640, 440, (240, 176, 104), 0.88),
        (1840, 260, 640, 440, (120, 158, 196), 0.72),
        (460, 960, 560, 420, (212, 130, 128), 0.62),
        (1920, 1000, 540, 420, (236, 186, 140), 0.70),
        (1200, 620, 440, 320, (248, 216, 180), 0.60),
    ]), "first-submission-golden.jpg", FIRST_SUB)
    # First-submission day-10 reminder: amber and rose (approved 2026-12-22).
    save(stage_gels(FIRST_SUB_REM, (246, 234, 222), [
        (560, 240, 640, 440, (206, 128, 72), 0.85),
        (1840, 260, 640, 440, (150, 84, 92), 0.72),
        (460, 960, 560, 420, (226, 176, 104), 0.75),
        (1920, 1000, 540, 420, (120, 120, 160), 0.50),
        (1200, 620, 440, 320, (244, 206, 160), 0.60),
    ]), "first-submission-reminder.jpg", FIRST_SUB_REM)

if __name__ == "__main__":
    main()
