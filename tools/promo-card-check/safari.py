# Temporary (2026-12-17): real Safari (safaridriver) check of the card samples, phone widths via same-origin iframes.
import sys, os, json, time
from selenium import webdriver
OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True)
WIDTHS = [320, 375, 390, 414, 430]
res = {}
d = webdriver.Safari()
d.set_window_rect(0, 0, 1900, 1100)
for name, base in [("main", "http://127.0.0.1:8001"), ("fix", "http://127.0.0.1:8000")]:
    d.get(f"{base}/__wrap.html")
    time.sleep(18)
    js = """const out={};for(const f of document.querySelectorAll('iframe')){const w=f.contentWindow,doc=f.contentDocument;const s=[...doc.querySelectorAll('.cdx-sample')];
    const card=s[2]&&s[2].closest('.cdx-sizecard');if(card)card.scrollIntoView({block:'center'});
    out[f.id]={vw:w.innerWidth,sw:doc.documentElement.scrollWidth,cards:s.map(x=>{const c=x.closest('.agd-card').getBoundingClientRect(),r=x.getBoundingClientRect(),i=x.firstElementChild&&x.firstElementChild.getBoundingClientRect();return {sample:[Math.round(r.left),Math.round(r.right),Math.round(r.height)],box:[Math.round(c.left),Math.round(c.right)],drawn:i?[Math.round(i.left),Math.round(i.right)]:null,fits:r.right<=c.right+0.5&&(!i||i.right<=c.right+0.5)};})};}
    return JSON.stringify(out);"""
    time.sleep(1)
    m = json.loads(d.execute_script(js)); time.sleep(2)
    m = json.loads(d.execute_script(js)); res[name] = m
    d.save_screenshot(f"{OUT}/safari-{name}.png")
d.quit()
json.dump(res, open(f"{OUT}/safari.json", "w"), indent=1)
for n, fr in res.items():
    for k, v in fr.items():
        print("safari", n, k, f"vw={v['vw']} sw={v['sw']} " + " ".join(("OK" if c["fits"] else "OVER") + str(c["sample"]) + "/" + str(c["box"]) + "/drawn" + str(c["drawn"]) for c in v["cards"]))
