//! Opening the direct path. Both sides meet once over the provider's relay (a few lines of text), then everything is UDP between them.
//! Order matters: the client's first packets die on the way (they only open its own NAT), then the server sends first. A packet that reached the
//! server's NAT uninvited would move the server to another outside port.
use crate::{Link, Opts};
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};
const STUN: [&str; 2] = ["stun.l.google.com:19302", "stun.cloudflare.com:3478"];

/// Our address as the outside sees it, from each server that answers.
pub fn outside(u: &UdpSocket) -> Vec<SocketAddr> {
    let mut out = vec![]; let mut ids = vec![];
    for (i, s) in STUN.iter().enumerate() {
        let Some(a) = s.to_socket_addrs().ok().and_then(|mut x| x.find(|a| a.is_ipv4())) else { continue };
        let mut q = vec![0, 1, 0, 0, 0x21, 0x12, 0xA4, 0x42]; let t = Instant::now().elapsed().as_nanos() as u64 ^ (u as *const _ as u64) ^ std::process::id() as u64; q.extend([i as u8 + 1; 4]); q.extend(t.to_le_bytes()); ids.push(q[8..20].to_vec()); let _ = u.send_to(&q, a);
    }
    let end = Instant::now() + Duration::from_millis(1500); let mut b = [0u8; 1500]; let mut n_ok = 0; u.set_read_timeout(Some(Duration::from_millis(100))).ok();
    while n_ok < ids.len() && Instant::now() < end {
        let Ok((n, _)) = u.recv_from(&mut b) else { continue }; if n < 20 || !ids.iter().any(|i| i[..] == b[8..20]) { continue }
        let mut i = 20; n_ok += 1;
        while i + 4 <= n { let (t, l) = (u16::from_be_bytes([b[i], b[i + 1]]), u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize);
            if t == 0x20 && i + 12 <= n { let p = u16::from_be_bytes([b[i + 6], b[i + 7]]) ^ 0x2112; let a = SocketAddr::from(([b[i + 8] ^ 0x21, b[i + 9] ^ 0x12, b[i + 10] ^ 0xA4, b[i + 11] ^ 0x42], p)); if !out.contains(&a) { out.push(a) } }
            i += 4 + l + (4 - l % 4) % 4; }
    }
    out
}
fn ttl(u: &UdpSocket, v: libc::c_int) { unsafe { libc::setsockopt(u.as_raw_fd(), libc::IPPROTO_IP, libc::IP_TTL, &v as *const _ as *const _, 4); } }
fn line(r: &mut impl BufRead) -> Result<String, String> { let mut s = String::new(); match r.read_line(&mut s) { Ok(0) => Err("the other side hung up".into()), Ok(_) => Ok(s.trim().into()), Err(e) => Err(e.to_string()) } }
fn addrs(s: &str) -> Vec<SocketAddr> { s.split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect() }
fn join(v: &[SocketAddr]) -> String { v.iter().map(|a| a.to_string()).collect::<Vec<_>>().join(" ") }
/// Keeps strangers who find the relay's port from taking the session; checked once, when meeting.
fn key() -> String { std::env::var("LIVE_KEY").unwrap_or_default() }
fn udp() -> Result<UdpSocket, String> { UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string()) }

/// On one machine or one private network the inside address is the one to use. Only the client can tell: the relay reaches the server from a private address too.
fn near_by(t: &TcpStream, u: &UdpSocket) -> Option<SocketAddr> { match t.peer_addr().ok()?.ip() { std::net::IpAddr::V4(a) if a.is_loopback() || a.is_private() => Some(SocketAddr::new(t.local_addr().ok()?.ip(), u.local_addr().ok()?.port())), _ => None } }

/// How to open, per attempt. `None`: the server sends first, which opens its NAT (the packets are dropped at ours), and we start a little later.
/// `Some(reach)`: we first open our own NATs with packets that travel only so many hops.
fn ways() -> Vec<Option<std::ops::RangeInclusive<i32>>> { let w = vec![None, Some(2..=8), None, Some(2..=4), Some(4..=12)]; match std::env::var("LIVE_WAY").ok().and_then(|x| x.parse::<usize>().ok()) { Some(i) => vec![w[i].clone(); WAYS], None => w } }
const WAYS: usize = 5;

/// Client: meet the server behind `relay` ("host:port") and open the path. -> (relay connection, socket, the server's address)
fn meet(relay: &str, what: &str) -> Result<(BufReader<TcpStream>, UdpSocket, SocketAddr), String> {
    let a = relay.to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("unknown relay")?; let t = TcpStream::connect_timeout(&a, Duration::from_secs(10)).map_err(|e| e.to_string())?;
    t.set_nodelay(true).ok(); t.set_read_timeout(Some(Duration::from_secs(15))).ok(); let mut w = t.try_clone().map_err(|e| e.to_string())?; let mut r = BufReader::new(t);
    let near = near_by(&w, &udp()?).is_some(); writeln!(w, "{what}:{}{}", key(), if near { " near" } else { "" }).map_err(|e| e.to_string())?; let mut seen = vec![];
    for way in ways() {
        let u = udp()?; let mine = match near_by(&w, &u) { Some(a) => vec![a], None => outside(&u) }; let theirs = addrs(&line(&mut r)?); seen.push((mine.len(), theirs.len()));
        if let Some(reach) = way.clone() { for v in reach { ttl(&u, v); for p in &theirs { let _ = u.send_to(b"op", p); } } ttl(&u, 64); }
        writeln!(w, "at {}", join(&mine)).map_err(|e| e.to_string())?;
        let (t0, mut b) = (Instant::now(), [0u8; 64]); u.set_read_timeout(Some(Duration::from_millis(25))).ok();
        while t0.elapsed() < Duration::from_millis(1300) { if way.is_none() && t0.elapsed() > Duration::from_millis(200) { for p in &theirs { let _ = u.send_to(b"hi", p); } }
            if let Ok((2, p)) = u.recv_from(&mut b) { if &b[..2] == b"hi" || &b[..2] == b"yo" { for _ in 0..3 { let _ = u.send_to(b"yo", p); } writeln!(w, "open").ok(); if std::env::var("LIVE_SAY").is_ok() { eprintln!("livenet: open with {way:?}, outside ports (here, there) {seen:?}"); } return Ok((r, u, p)) } } }
        writeln!(w, "again").map_err(|e| e.to_string())?;
    }
    Err(format!("the direct path did not open (outside ports here and there, per attempt: {seen:?})"))
}
/// The direct round trip to a server, in microseconds (median of 25).
pub fn probe(relay: &str) -> Result<u64, String> {
    let (_r, u, p) = meet(relay, "probe")?; let mut v = vec![]; let mut b = [0u8; 64]; u.set_read_timeout(Some(Duration::from_millis(300))).ok();
    for i in 0..25u8 { let t = Instant::now(); let _ = u.send_to(&[b'e', i, 0, 0], p); while let Ok((n, _)) = u.recv_from(&mut b) { if n == 4 && b[0] == b'e' && b[1] == i { v.push(t.elapsed().as_micros() as u64); break } } std::thread::sleep(Duration::from_millis(5)); }
    for _ in 0..3 { let _ = u.send_to(b"done", p); }
    v.sort(); if v.is_empty() { Err("no answer on the direct path".into()) } else { Ok(v[v.len() / 2]) }
}
pub fn connect(relay: &str, o: Opts) -> Result<Link, String> { let (_r, u, p) = meet(relay, "session")?; std::thread::sleep(Duration::from_millis(150)); Link::open(u, p, false, o) }

/// Takes sessions and answers probes, every connection on its own thread: one that says nothing holds up nobody else.
pub struct Listener(std::sync::Mutex<std::sync::mpsc::Receiver<Link>>);
impl Listener {
    /// On every address, or only on the one in LIVE_BIND.
    pub fn new(port: u16, o: Opts) -> Result<Self, String> {
        let l = TcpListener::bind((std::env::var("LIVE_BIND").as_deref().unwrap_or("0.0.0.0"), port)).map_err(|e| e.to_string())?; let (tx, rx) = std::sync::mpsc::channel(); let open = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        std::thread::spawn(move || for t in l.incoming() {
            let Ok(t) = t else { std::thread::sleep(Duration::from_millis(20)); continue }; use std::sync::atomic::Ordering::SeqCst;
            if open.fetch_add(1, SeqCst) >= 64 { open.fetch_sub(1, SeqCst); continue }
            let (tx, open) = (tx.clone(), open.clone());
            std::thread::spawn(move || { match Listener::serve(t, o) { Ok(Some(l)) => { let _ = tx.send(l); } Ok(None) => {} Err(e) => eprintln!("livenet: {e}") } open.fetch_sub(1, SeqCst); });
        });
        Ok(Listener(std::sync::Mutex::new(rx)))
    }
    /// The next session, if one comes within `wait`.
    pub fn accept(&self, wait: Duration) -> Option<Link> { self.0.lock().unwrap().recv_timeout(wait).ok() }
    fn serve(t: TcpStream, o: Opts) -> Result<Option<Link>, String> {
        t.set_nonblocking(false).ok(); t.set_nodelay(true).ok(); t.set_read_timeout(Some(Duration::from_secs(8))).ok(); let mut w = t.try_clone().map_err(|e| e.to_string())?; let mut r = BufReader::new(t);
        let what = line(&mut r)?; let (what, near) = match what.strip_suffix(" near") { Some(w) => (w.to_string(), true), None => (what, false) }; let (what, k) = what.split_once(':').map(|(a, b)| (a.to_string(), b.to_string())).unwrap_or((what, String::new())); if k != key() { return Err("wrong key".into()) } if what != "probe" && what != "session" { return Err("not one of ours".into()) }
        let mut open = None;
        for _ in 0..WAYS {
            let u = udp()?; let mine = match near_by(&w, &u).filter(|_| near) { Some(a) => vec![a], None => outside(&u) }; writeln!(w, "at {}", join(&mine)).map_err(|e| e.to_string())?; let theirs = addrs(&line(&mut r)?);
            let (end, mut b, mut peer) = (Instant::now() + Duration::from_millis(1300), [0u8; 64], None); u.set_read_timeout(Some(Duration::from_millis(20))).ok();
            while peer.is_none() && Instant::now() < end { for p in &theirs { let _ = u.send_to(b"hi", p); } while let Ok((n, p)) = u.recv_from(&mut b) { if n == 2 && (&b[..2] == b"yo" || &b[..2] == b"hi") { for _ in 0..3 { let _ = u.send_to(b"yo", p); } peer = Some(p); break } } }
            if line(&mut r)? == "open" { if let Some(p) = peer { open = Some((u, p)); } break }
        }
        let mut b = [0u8; 64]; let Some((u, p)) = open else { return Err("the direct path did not open".into()) };
        if what == "session" { return Link::open(u, p, true, o).map(Some) }
        u.set_read_timeout(Some(Duration::from_secs(1))).ok(); while let Ok((n, p)) = u.recv_from(&mut b) { if &b[..n] == b"done" { break } if n == 4 { let _ = u.send_to(&b[..n], p); } }
        Ok(None)
    }
}
