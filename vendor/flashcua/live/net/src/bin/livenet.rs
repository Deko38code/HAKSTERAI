//! livenet sim <up Mbit/s> <rtt ms> <loss %> <burst> <sizes file> <spare>   both ends here, a slow lossy link between them
//! livenet far|near <fd> <peer> [sizes file]                              the same traffic over a real path
//! livenet probe <relay host:port>...   the direct round trips     livenet load <relay> <sizes file>   the traffic below, to a server
//! livenet serve <port>                 the other end of both
//! Traffic: a frame every 100 ms and audio every 10 ms up; a token message every 4 ms down.
use livenet::{Link, Opts};
use std::{net::*, os::fd::FromRawFd, sync::{atomic::{AtomicBool, Ordering::Relaxed}, Arc, Mutex}, time::{Duration, Instant}};
const FRAME: u8 = 1; const AUDIO: u8 = 130; const TOKEN: u8 = 193; const ECHO: u8 = 131;
fn say(n: &str, v: &mut [f64]) { if v.is_empty() { println!("  {n:22} none"); return } v.sort_by(|a, b| a.partial_cmp(b).unwrap()); let q = |p: f64| v[((v.len() - 1) as f64 * p) as usize]; println!("  {n:22} {:5} messages: median {:6.1} ms  p90 {:6.1}  p99 {:6.1}  worst {:6.1}", v.len(), q(0.5), q(0.9), q(0.99), q(1.0)); }
struct Rng(u64); impl Rng { fn f(&mut self) -> f64 { self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17; (self.0 >> 11) as f64 / (1u64 << 53) as f64 } }
fn shim(up: f64, half: Duration, loss: f64, burst: f64) -> (SocketAddr, SocketAddr) {
    // two sockets: the near side talks to `a`, the far side to `b`
    let a = UdpSocket::bind("127.0.0.1:0").unwrap(); let b = UdpSocket::bind("127.0.0.1:0").unwrap(); let r = (a.local_addr().unwrap(), b.local_addr().unwrap());
    let peers = Arc::new(Mutex::new([None::<SocketAddr>; 2]));
    for dir in 0..2 {
        let (rx, tx) = if dir == 0 { (a.try_clone().unwrap(), b.try_clone().unwrap()) } else { (b.try_clone().unwrap(), a.try_clone().unwrap()) }; let (peers, peers_all) = (peers.clone(), peers.clone());
        let rate = if dir == 0 { up } else { up * 5.0 } * 1e6 / 8.0; let (stx, srx) = std::sync::mpsc::channel::<(Instant, Vec<u8>)>();
        std::thread::spawn(move || { let (mut b, mut free, mut g, mut bad) = ([0u8; 2048], Instant::now(), Rng(0x9E3779B97F4A7C15 + dir as u64), false);
            while let Ok((n, f)) = rx.recv_from(&mut b) { peers.lock().unwrap()[dir] = Some(f); let now = Instant::now();
                bad = if bad { g.f() < 1.0 - 1.0 / burst } else { g.f() < loss / burst / (1.0 - loss) }; if bad { continue }
                let wait = free.saturating_duration_since(now); if wait > Duration::from_millis(120) { continue } // (the router's queue is full)
                free = now.max(free) + Duration::from_secs_f64((n + 28) as f64 / rate); let _ = stx.send((free + half, b[..n].to_vec())); } });
        let pe = peers_all.clone(); std::thread::spawn(move || { for (t, d) in srx { let now = Instant::now(); if t > now { let w = t - now; if w > Duration::from_micros(200) { std::thread::sleep(w - Duration::from_micros(100)) } while Instant::now() < t { std::hint::spin_loop() } } if let Some(p) = pe.lock().unwrap()[1 - dir] { let _ = tx.send_to(&d, p); } } });
    }
    r
}

fn near(l: Arc<Link>, sizes: Vec<usize>, t0: Instant, frames: usize, same_clock: bool) {
    let stop = Arc::new(AtomicBool::new(false)); let (l2, s2) = (l.clone(), stop.clone());
    let rx = std::thread::spawn(move || { let (mut tok, mut ef, mut ea) = (vec![], vec![], vec![]); while !s2.load(Relaxed) { match l2.recv(Duration::from_millis(20)) { Err(_) => break, Ok(None) => {}, Ok(Some(m)) => { let now = t0.elapsed().as_secs_f64() * 1e3; let at = f64::from_le_bytes(m.data[1..9].try_into().unwrap()); if m.kind == TOKEN { tok.push(now - at) } else if m.data[0] == FRAME { ef.push(now - at) } else { ea.push(now - at) } } } } (tok, ef, ea) });
    let start = Instant::now(); let (mut fi, mut skipped, mut left) = (0usize, 0, 0u64);
    for i in 0..frames * 10 {
        let at = start + Duration::from_millis(10 * i as u64); if let Some(w) = at.checked_duration_since(Instant::now()) { std::thread::sleep(w) }
        let mk = |k: u8, n: usize| { let mut r = Rng(0x9E37 + n as u64 * 7919 + i as u64); let mut b: Vec<u8> = (0..n.max(17)).map(|_| (r.f() * 256.0) as u8).collect(); let c = sum(&b[17..]); b[9..17].copy_from_slice(&c.to_le_bytes()); b[0] = k; b[1..9].copy_from_slice(&(t0.elapsed().as_secs_f64() * 1e3).to_le_bytes()); b };
        if i % 10 == 5 { if l.waiting() > 0 { skipped += 1; left = left.max(l.waiting()); } else { let n = sizes[fi % sizes.len()]; fi += 1; l.send(FRAME, &mk(FRAME, n)); } } l.send(AUDIO, &mk(AUDIO, 330));
    }
    std::thread::sleep(Duration::from_millis(1500)); stop.store(true, Relaxed); let (mut t, mut f, mut a) = rx.join().unwrap();
    say("frame up, answer back", &mut f); say("audio up, answer back", &mut a); if same_clock { say("token down", &mut t); }
    println!("  frames sent {fi}, skipped because the one before was still leaving {skipped} (most left over {} KB)", left / 1000);
    let s = l.stats(); println!("  sent {} packets; this side: rebuilt {}, asked {}, sent again {}; pace {:.0} Mbit/s, round trip {:.1} ms, lost {}", s.sent.load(Relaxed), s.rebuilt.load(Relaxed), s.asked.load(Relaxed), s.resent.load(Relaxed), s.rate.load(Relaxed) as f64 * 8e-6, l.rtt().as_secs_f64() * 1e3, l.lost());
}
fn far(l: Arc<Link>, t0: Instant) {
    let l2 = l.clone(); let stop = Arc::new(AtomicBool::new(false)); let s2 = stop.clone();
    let h = std::thread::spawn(move || { while !s2.load(Relaxed) { let mut b = vec![5u8; 30]; b[1..9].copy_from_slice(&(t0.elapsed().as_secs_f64() * 1e3).to_le_bytes()); l2.send(TOKEN, &b); std::thread::sleep(Duration::from_millis(4)); } });
    loop { match l.recv(Duration::from_secs(5)) { Ok(Some(m)) => { if sum(&m.data[17..]) != u64::from_le_bytes(m.data[9..17].try_into().unwrap()) { BAD.fetch_add(1, Relaxed); } GOOD.fetch_add(1, Relaxed); l.send(ECHO, &m.data[..9]); } _ => break } }
    stop.store(true, Relaxed); let _ = h.join(); let s = l.stats(); println!("  far side: rebuilt {}, asked {}; DAMAGED {} of {} messages", s.rebuilt.load(Relaxed), s.asked.load(Relaxed), BAD.load(Relaxed), GOOD.load(Relaxed));
}
static BAD: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0); static GOOD: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
fn sum(b: &[u8]) -> u64 { b.iter().fold(0xcbf29ce484222325u64, |h, x| (h ^ *x as u64).wrapping_mul(0x100000001b3)) }
fn sizes(p: &str) -> Vec<usize> { std::fs::read_to_string(p).unwrap().split_whitespace().map(|x| x.parse().unwrap()).collect() }
fn main() {
    let a: Vec<String> = std::env::args().collect(); let t0 = Instant::now(); let f = |i: usize| a[i].parse::<f64>().unwrap();
    if a[1] == "sim" {
        let (ad_a, ad_b) = shim(f(2), Duration::from_secs_f64(f(3) / 2e3), f(4) / 100.0, f(5)); let o = Opts { spare: f(7), ..Default::default() };
        let s = UdpSocket::bind("127.0.0.1:0").unwrap(); s.send_to(b"x", ad_b).unwrap(); std::thread::sleep(Duration::from_millis(50)); // the link learns where the far side is
        let h = std::thread::spawn(move || { let l = Arc::new(Link::open(s, ad_b, true, o).unwrap()); far(l, t0) });
        let l = Arc::new(Link::open(UdpSocket::bind("127.0.0.1:0").unwrap(), ad_a, false, o).unwrap()); near(l.clone(), sizes(&a[6]), t0, 300, true); drop(l); h.join().unwrap();
    } else if a[1] == "probe" {
        let h: Vec<_> = a[2..].iter().cloned().map(|x| std::thread::spawn(move || (livenet::path::probe(&x), x))).collect();
        for x in h { let (r, x) = x.join().unwrap(); match r { Ok(v) => println!("{x} {:.1}", v as f64 / 1e3), Err(e) => println!("{x} closed: {e}") } }
    } else if a[1] == "load" {
        let l = Arc::new(livenet::path::connect(&a[2], Opts::default()).unwrap()); near(l, sizes(&a[3]), t0, 300, false)
    } else if a[1] == "serve" {
        let l = livenet::path::Listener::new(a[2].parse().unwrap(), Opts::default()).unwrap(); loop { if let Some(k) = l.accept(Duration::from_secs(3600)) { far(Arc::new(k), Instant::now()) } }
    } else {
        let s = unsafe { UdpSocket::from_raw_fd(a[2].parse().unwrap()) }; let l = Arc::new(Link::open(s, a[3].parse().unwrap(), a[1] == "far", Opts::default()).unwrap());
        if a[1] == "far" { far(l, t0) } else { near(l, sizes(&a[4]), t0, 300, false) }
    }
}
