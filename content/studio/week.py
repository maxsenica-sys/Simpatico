"""Packs one week from a dated schedule (content/schedule_wN.csv) into content/out/zips/Simpatico-week-N.zip:
an index.html with every post in posting order (date, Instagram and TikTok times, media, captions to copy)
and one folder per post. Run after render.mjs and reel.mjs:  python3 content/studio/week.py 2"""
import csv, html, os, sys, zipfile
here = os.path.dirname(os.path.abspath(__file__))
week = sys.argv[1]
out = os.path.join(here, "..", "out")
rows = list(csv.DictReader(open(os.path.join(here, "..", f"schedule_w{week}.csv"))))
queue = {r["post_id"]: r for r in csv.DictReader(open(os.path.join(here, "..", "queue.csv")))}
dirs = {d.split("_")[0]: d for d in os.listdir(out) if d.startswith("S") and "_" in d}
esc = lambda s: html.escape(str(s), quote=False)
read = lambda p: open(p, encoding="utf-8").read().strip()

def media(fmt, d):
    if fmt == "carousel":
        imgs = [f"{d}/{side}/{f}" for side in ("instagram", "tiktok") for f in sorted(os.listdir(os.path.join(out, d, side)), key=lambda x: int(x.split("-")[1].split(".")[0]))]
        return "".join(f'<img loading="lazy" src="{i}">' for i in imgs)
    if fmt == "still":
        return f'<img loading="lazy" src="{d}/instagram.png"><img loading="lazy" src="{d}/tiktok.png">'
    return "".join(f'<video controls muted preload="metadata" src="{d}/{f}"></video>' for f in ("reel-instagram.mp4", "reel-tiktok.mp4"))

body, day, folders = "", None, []
for r in rows:
    pid, d = r["post_id"], dirs[r["post_id"]]
    q = queue[pid]
    folders.append(d)
    if r["day"] != day:
        body += f'<h2>Day {r["day"]} · {esc(r["date"])}</h2>'
        day = r["day"]
    when = f'Instagram: {r["instagram_time"]}' + (f' · TikTok: {r["tiktok_time"]}' if r["tiktok_time"] else " · not on TikTok")
    vo = f'<pre data-l="Voiceover to record">{esc(q["voiceover_script"])}</pre>' if r["format"] == "reel" else ""
    tt = f'<pre data-l="TikTok caption (sound: {esc(q["tiktok_sound"])})">{esc(read(os.path.join(out, d, "tiktok.txt")))}</pre>' if r["tiktok_time"] else ""
    body += (f'<div class="post"><h3>{pid} · {r["format"]} · {esc(q["hook"])}</h3><div class="meta">{esc(r["date"])} · {when} · folder {d}</div>'
             f'<div class="strip">{media(r["format"], d)}</div><pre data-l="Instagram caption">{esc(read(os.path.join(out, d, "instagram.txt")))}</pre>{tt}{vo}</div>')

title = f"Week {week}: {rows[0]['date'][4:10].strip()} to {rows[-1]['date'][4:10].strip()} 2026"
page = f"""<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Simpatico content</title><style>
body{{margin:0;background:#0b0d10;color:#f4f5f7;font:16px/1.45 -apple-system,system-ui,sans-serif;padding:20px}}
h1{{font-size:26px}}h2{{margin:34px 0 10px;font-size:20px;color:#5fe0bd}}
.post{{background:#15181d;border-radius:18px;padding:16px;margin:12px 0}}
.post h3{{margin:0 0 4px;font-size:17px}}.meta{{color:#9aa3ad;font-size:14px;margin-bottom:10px}}
.strip{{display:flex;gap:8px;overflow-x:auto;padding-bottom:6px}}.strip img,.strip video{{height:300px;border-radius:10px;flex:none}}
pre{{white-space:pre-wrap;background:#0b0d10;border-radius:10px;padding:10px 12px;font:14px/1.4 inherit;margin:8px 0 0;cursor:pointer}}
pre:before{{content:attr(data-l) "  (tap to copy)";display:block;color:#5b8cff;font-weight:700;font-size:12px;margin-bottom:3px}}
</style><h1>Simpatico: {esc(title)} ({len(rows)} posts)</h1><p class="meta">Each post has its own folder beside this file. Instagram: 3 a day (8:00 am, 12:30 pm, 7:00 pm). TikTok: 2 a day (12:30 pm carousel, 7:00 pm video); stills are Instagram only. Instagram files are 1080 x 1350 (reels 1080 x 1920); TikTok files are 1080 x 1920.</p>
{body}<script>document.querySelectorAll('pre').forEach(p=>p.onclick=()=>navigator.clipboard.writeText(p.textContent))</script>"""

name = f"Simpatico week {week}"
os.makedirs(os.path.join(out, "zips"), exist_ok=True)
path = os.path.join(out, "zips", f"Simpatico-week-{week}.zip")
with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as z:
    z.writestr(name + "/index.html", page)
    for d in folders:
        for root, _, files in os.walk(os.path.join(out, d)):
            for f in sorted(files):
                if f.endswith(".part"): continue
                full = os.path.join(root, f)
                z.write(full, os.path.join(name, os.path.relpath(full, out)))
print(path, round(os.path.getsize(path) / 1e6), "MB", len(folders), "posts")
