"""The page Chrome shows now (chrome.sh started it with DevTools on $CDP): prints its URL and title; with --url-has / --title-has, exits 1 unless they match."""
import argparse, json, os, sys, urllib.parse, urllib.request
a = argparse.ArgumentParser(); a.add_argument("--url-has", action="append", default=[]); a.add_argument("--title-has", action="append", default=[]); a = a.parse_args()
pages = [p for p in json.load(urllib.request.urlopen(f"http://localhost:{os.environ.get('CDP') or 9222 + int(os.environ.get('DISPLAY', ':0').split(':')[1].split('.')[0])}/json")) if p["type"] == "page"]
p = pages[0] if pages else {"url": "", "title": ""}                                       # (the most recently active tab comes first)
url = urllib.parse.unquote(p["url"]); print(json.dumps({"url": url, "title": p["title"]}))
ok = all(s.lower() in url.lower() for s in a.url_has) and all(s.lower() in p["title"].lower() for s in a.title_has)
sys.exit(0 if ok else 1)
