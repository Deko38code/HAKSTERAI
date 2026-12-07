#!/usr/bin/env python3
"""Additive patch: TopReels free-website giveaway traffic layer.

Adds social preview meta, a prominent giveaway hub (countdown, prize list,
share links), a nav link, a hero CTA, and one self-contained script.
Nothing existing is removed or rewritten except the <title> suffix and the
rules open-date correction.
"""
import io
import sys

PATH = sys.argv[1] if len(sys.argv) > 1 else "index.html"
src = io.open(PATH, encoding="utf-8").read()
orig_len = len(src)


def must_replace(text, old, new, label):
    n = text.count(old)
    if n != 1:
        raise SystemExit("%s: expected 1 match, found %d" % (label, n))
    return text.replace(old, new, 1)


# 1. title suffix (giveaway in search + shares)
src = must_replace(
    src,
    "<title>$TOP$REELS$ — The Top of the Feed · AI Ad Reels Leaderboard</title>",
    "<title>$TOP$REELS$ — The Top of the Feed · AI Ad Reels Leaderboard · Free Website Giveaway</title>",
    "title",
)

# 2. social / SEO meta after the viewport tag
META = (
    '<meta name="description" content="TopReels ranks the funniest AI-generated ad reels by real hook rates — and gives away a free $999 website build. Free entry, no purchase necessary.">\n'
    '<link rel="canonical" href="https://topreels-3230f40cc3.haksterai.com/">\n'
    '<meta name="theme-color" content="#0a0b0e">\n'
    '<meta property="og:type" content="website">\n'
    '<meta property="og:site_name" content="TopReels">\n'
    '<meta property="og:title" content="TopReels — Free Website Giveaway ($999 build, free entry)">\n'
    '<meta property="og:description" content="One free entry per verified account. Win a complete website build from ten designs. No purchase necessary. 18+, US residents.">\n'
    '<meta property="og:url" content="https://topreels-3230f40cc3.haksterai.com/">\n'
    '<meta property="og:image" content="https://topreels-3230f40cc3.haksterai.com/assets/og-topreels-giveaway.png">\n'
    '<meta property="og:image:width" content="1200">\n'
    '<meta property="og:image:height" content="630">\n'
    '<meta name="twitter:card" content="summary_large_image">\n'
    '<meta name="twitter:title" content="TopReels — Free Website Giveaway ($999 build)">\n'
    '<meta name="twitter:description" content="Free entry, no purchase necessary. 18+, US residents. One entry per verified account.">\n'
    '<meta name="twitter:image" content="https://topreels-3230f40cc3.haksterai.com/assets/og-topreels-giveaway.png">'
)
src = must_replace(
    src,
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n' + META,
    "meta",
)

# 3. nav link (first item)
src = must_replace(
    src,
    '<a href="#board">Leaderboard</a><a href="#creators">Creators</a>',
    '<a href="#giveaway-hub">\U0001f381 Free Site</a><a href="#board">Leaderboard</a><a href="#creators">Creators</a>',
    "nav",
)

# 4. hero CTA
src = must_replace(
    src,
    '        <a class="btn btn-ghost" href="#creators">Meet the creators</a>\n      </div>',
    '        <a class="btn btn-ghost" href="#creators">Meet the creators</a>\n'
    '        <a class="btn btn-ghost" href="#giveaway-hub">\U0001f381 Free website giveaway</a>\n'
    '      </div>',
    "hero-cta",
)

# 5. hub section before the leaderboard
PRIZES = [
    "TapLocal", "BookBloom", "CartDash", "MenuMingle", "EventNest",
    "GearGlow", "HomeSpark", "StayScout", "CreatorKit", "ClassPop",
]
prize_html = "".join('<span class="p">%s</span>' % p for p in PRIZES)

SECTION = """<section class="gv" id="giveaway-hub">
  <div class="wrap">
    <div class="gv-card">
      <div>
        <span class="gv-chip">\U0001f381 Free entry · No purchase necessary</span>
        <h2>Win a <em>free website build</em></h2>
        <p>A complete small-business website from our reserved catalog — ten designs, <b style="color:var(--txt)">$999 ARV</b>. One free entry per verified account. Your plan never changes your odds.</p>
        <div id="gvState" role="status" aria-live="polite" style="font-size:12.5px;font-weight:800;color:var(--lime);margin-top:8px">Entries are open now — free entry, no purchase</div>
        <div class="gv-count" id="gvCountdown" aria-hidden="true"></div>
        <div class="gv-actions">
          <a class="btn btn-gold" href="#giveaway">\U0001f39f️ Enter free</a>
          <a class="btn btn-ghost" href="giveaway-rules.html" target="_blank" rel="noopener">Official rules</a>
        </div>
        <div class="gv-share">
          <span>Share the giveaway:</span>
          <a id="gvShareX" href="https://twitter.com/intent/tweet" target="_blank" rel="noopener nofollow">\U0001d54f Post</a>
          <a id="gvShareFb" href="https://www.facebook.com/sharer/sharer.php" target="_blank" rel="noopener nofollow">Facebook</a>
          <a id="gvShareWa" href="https://wa.me/" target="_blank" rel="noopener nofollow">WhatsApp</a>
          <button id="gvCopy" type="button">\U0001f517 Copy link</button>
        </div>
        <div class="gv-fine">18+ and a US resident with a verified Google account. Entries close 2026-12-28 23:59 UTC. One entry per person. A free-entry sweepstakes — not a lottery, and no purchase or plan changes your odds.</div>
      </div>
      <div>
        <div class="gv-side-h">\U0001f3c6 Winner picks one of ten builds</div>
        <div class="gv-prizes">%s</div>
        <div class="gv-fine">Odds depend on the number of eligible entries. The drawing is a computerized random selection over a locked, fingered entry list.</div>
      </div>
    </div>
  </div>
</section>

""" % prize_html

src = must_replace(src, '<section class="board" id="board">', SECTION + '<section class="board" id="board">', "hub")

# 6. styles
STYLE = """<style id="giveaway-hub-style">
/* giveaway hub — additive */
.gv{padding:clamp(30px,5vw,58px) 0}
.gv-card{display:grid;grid-template-columns:1.15fr .85fr;gap:clamp(18px,3vw,36px);align-items:center;border:1px solid rgba(255,209,102,.32);border-radius:22px;padding:clamp(18px,3vw,34px);background:radial-gradient(120% 140% at 0% 0%,rgba(255,209,102,.14),transparent 55%),radial-gradient(120% 150% at 100% 100%,rgba(139,92,246,.16),transparent 60%),var(--card)}
.gv-chip{display:inline-flex;align-items:center;gap:8px;background:rgba(182,255,46,.1);border:1px solid rgba(182,255,46,.4);color:var(--lime);font-size:12px;font-weight:800;border-radius:999px;padding:6px 14px;letter-spacing:.3px}
.gv h2{font-size:clamp(24px,3.4vw,38px);line-height:1.1;margin:14px 0 10px;letter-spacing:-.5px}
.gv h2 em{font-style:normal;color:var(--gold)}
.gv p{color:var(--dim);font-size:15px;line-height:1.6;max-width:52ch}
.gv-count{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0 18px}
.gv-count .u{min-width:74px;text-align:center;background:#0e1116;border:1px solid var(--line);border-radius:12px;padding:9px 10px}
.gv-count .u b{display:block;font-size:22px;font-variant-numeric:tabular-nums;color:var(--txt);line-height:1.15}
.gv-count .u span{font-size:10px;text-transform:uppercase;letter-spacing:.8px;color:var(--dim)}
.gv-actions{display:flex;gap:10px;flex-wrap:wrap}
.gv-share{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:16px;font-size:12px;color:var(--dim)}
.gv-share a,.gv-share button{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--card2);color:var(--txt);border-radius:999px;padding:7px 13px;font-size:12px;font-weight:700;cursor:pointer}
.gv-share a:hover,.gv-share button:hover{border-color:var(--gold);color:var(--gold)}
.gv-prizes{display:flex;flex-wrap:wrap;gap:8px}
.gv-prizes .p{font-size:12px;font-weight:700;color:var(--txt);background:#0e1116;border:1px solid var(--line);border-radius:10px;padding:8px 11px;white-space:nowrap}
.gv-side-h{font-size:11px;text-transform:uppercase;letter-spacing:.9px;color:var(--dim);font-weight:800;margin-bottom:10px}
.gv-fine{font-size:11px;color:var(--dim);margin-top:14px;line-height:1.5}
@media(max-width:860px){.gv-card{grid-template-columns:1fr}}
@media(max-width:480px){.gv-card{padding:18px}.gv-count .u{min-width:0;flex:1 1 62px}.gv-actions .btn{flex:1 1 auto;justify-content:center}.gv-share{gap:6px}}
</style>
"""
src = must_replace(src, "</head>", STYLE + "</head>", "style")

# 7. script
SCRIPT = """<script id="giveaway-hub-script">
(function(){
  var API="https://rmt.haksterai.com";
  var CLOSES=Date.parse("2026-12-28T23:59:59Z");
  var box=document.getElementById("gvCountdown");
  function pad(n){return (n<10?"0":"")+n}
  function tick(){
    if(!box)return;
    var ms=CLOSES-Date.now();
    if(!(ms>0)){box.innerHTML='<div class="u" style="flex:1 1 100%"><b>Closed</b><span>entries closed</span></div>';return}
    var d=Math.floor(ms/86400000),h=Math.floor(ms/3600000)%24,m=Math.floor(ms/60000)%60,s=Math.floor(ms/1000)%60;
    box.innerHTML='<div class="u"><b>'+d+'</b><span>days</span></div><div class="u"><b>'+pad(h)+'</b><span>hours</span></div><div class="u"><b>'+pad(m)+'</b><span>mins</span></div><div class="u"><b>'+pad(s)+'</b><span>secs</span></div>';
  }
  tick();
  setInterval(tick,1000);
  try{
    fetch(API+"/api/topreels/giveaway/status",{cache:"no-store"}).then(function(r){return r.json()}).then(function(j){
      var g=j&&j.giveaway;
      if(g&&g.closesAt){var t=Date.parse(g.closesAt);if(t>0){CLOSES=t;tick();}}
      var st=document.getElementById("gvState");
      if(st&&g){
        if(g.entriesOpen){st.textContent="Entries are open now \\u2014 free entry, no purchase";st.style.color="var(--lime)";}
        else{st.textContent="Entries are closed.";st.style.color="var(--dim)";}
      }
    }).catch(function(){});
  }catch(e){}
  var url="https://topreels-3230f40cc3.haksterai.com/#giveaway-hub";
  var txt="Free entry: win a $999 website build from TopReels. No purchase necessary. 18+, US residents.";
  var e=encodeURIComponent;
  function set(id,href){var a=document.getElementById(id);if(a)a.href=href;}
  set("gvShareX","https://twitter.com/intent/tweet?text="+e(txt)+"&url="+e(url));
  set("gvShareFb","https://www.facebook.com/sharer/sharer.php?u="+e(url));
  set("gvShareWa","https://wa.me/?text="+e(txt+" "+url));
  var cp=document.getElementById("gvCopy");
  if(cp)cp.addEventListener("click",function(){
    function done(){var o="\U0001f517 Copy link";cp.textContent="\\u2713 Link copied";setTimeout(function(){cp.textContent=o;},1800);}
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(url).then(done,function(){cp.textContent="Copy failed";});}
    else{cp.textContent="Copy failed";}
  });
})();
</script>
"""
src = must_replace(src, "</body>", SCRIPT + "</body>", "script")

io.open(PATH, "w", encoding="utf-8").write(src)
print("patched %s: %d -> %d bytes" % (PATH, orig_len, len(src)))
