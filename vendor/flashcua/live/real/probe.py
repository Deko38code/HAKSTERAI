import sys; from pathlib import Path; sys.path.insert(0,str(Path(__file__).parent))
import modal, os
if modal.is_local(): from bench import image
else: image=None
app=modal.App("rt-live-probe",image=image)
@app.function(cpu=8,memory=8192,timeout=200,region="us-east",single_use_containers=True)
def p(k):
    import sys,time,subprocess; sys.path[:0]=["/real","/live"]; import desk; from desk import sh,bg,W,H
    from hands import Hands
    out=[]; os.environ["DISPLAY"]=":1"; desk.DESK.mkdir(exist_ok=True); bg(f"Xvfb :1 -screen 0 {W}x{H}x24 -nolisten tcp"); time.sleep(1.5); sh("xset s off -dpms; setxkbmap us"); bg("dbus-launch --exit-with-session xfce4-session"); time.sleep(9)
    out.append("procs "+sh("ps -eo comm | sort | uniq -c | grep -i 'xf\\|X\\|light\\|saver\\|panel'").replace("\n"," ; ")[:400])
    h=Hands(W,H); out.append("before "+sh("xdotool getmouselocation").strip())
    for n in range(3):
        h.run(("click",["27","10"],())); time.sleep(1.2); out.append(f"click {n}: "+sh("xdotool getmouselocation").strip()+" | windows "+str(len(sh("xwininfo -root -tree").splitlines()))+" | "+sh("wmctrl -l").replace("\n"," ; ")[:200]); h.run(("key",["Escape"],())); time.sleep(.3)
    sh("xdotool mousemove 980 1065 click 1"); time.sleep(4); out.append("xdotool click on the dock: "+sh("wmctrl -l").replace("\n"," ; ")[:200]); h.run(("click",["480","978"],())); time.sleep(5); out.append("our click on the dock: "+sh("wmctrl -l").replace("\n"," ; ")[:300]); return out
@app.local_entrypoint()
def main():
    for k,r in enumerate(p.map(range(5),return_exceptions=True)): print("=== machine",k); print("\n".join(r) if isinstance(r,list) else repr(r)[:500])
