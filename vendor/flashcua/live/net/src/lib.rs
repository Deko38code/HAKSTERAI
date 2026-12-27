//! The connection between the Mac app and the server: whole messages over QUIC datagrams.
//!
//! QUIC gives the handshake, path MTU, keep-alive and a connection that survives a change of network. What costs time in it is replaced:
//! - no slow start and no waiting for acknowledgements: a fixed window; we pace at the rate the link has shown it can carry;
//! - no retransmission as the normal answer to loss: every message carries spare packets (Reed-Solomon), any `k` of its packets rebuild it;
//!   a one-packet message goes out twice, the copy a little later. Only if that is not enough are the missing packets asked for;
//! - urgent messages (tokens, audio, sentences) overtake the rest of a large frame.
//! Messages of one kind are delivered in order; of a `STATE` kind only the newest counts.
use bytes::{BufMut, Bytes, BytesMut};
use quinn::congestion::{Controller, ControllerFactory};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use std::{any::Any, net::SocketAddr, net::UdpSocket};

pub mod path;

const HEAD: usize = 14; // kind u8, flags u8, id u32, seq u16, k u16, m u16, pad u16 (bytes missing in the last data packet)
const SHARD: usize = 1150; // fits a QUIC datagram at the smallest path MTU, 1200; even, as the code needs
const ASK: u8 = 255; // "send me these packets again": kind u8, id u32, count u16, seqs u16...
const RATE: u8 = 254; // "your packets came through at this rate": bytes/s u64
pub const URGENT: u8 = 128; // kinds from here on overtake
pub const STATE: u8 = 192; // ...and from here on each message replaces the ones before it (an action's text so far): the newest is delivered at once, what it replaces is never waited for

#[derive(Clone, Debug)]
struct Fixed(u64);
impl Controller for Fixed {
    fn on_congestion_event(&mut self, _: Instant, _: Instant, _: bool, _: u64) {}
    fn on_mtu_update(&mut self, _: u16) {}
    fn window(&self) -> u64 { self.0 }
    fn clone_box(&self) -> Box<dyn Controller> { Box::new(self.clone()) }
    fn initial_window(&self) -> u64 { self.0 }
    fn into_any(self: Box<Self>) -> Box<dyn Any> { self }
}
impl ControllerFactory for Fixed { fn build(self: Arc<Self>, _: Instant, _: u16) -> Box<dyn Controller> { Box::new((*self).clone()) } }

#[derive(Debug)]
struct NoCheck(Arc<rustls::crypto::CryptoProvider>); // whom we talk to was settled when the path was opened
impl rustls::client::danger::ServerCertVerifier for NoCheck {
    fn verify_server_cert(&self, _: &rustls::pki_types::CertificateDer<'_>, _: &[rustls::pki_types::CertificateDer<'_>], _: &rustls::pki_types::ServerName<'_>, _: &[u8], _: rustls::pki_types::UnixTime) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> { Ok(rustls::client::danger::ServerCertVerified::assertion()) }
    fn verify_tls12_signature(&self, m: &[u8], c: &rustls::pki_types::CertificateDer<'_>, d: &rustls::DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> { rustls::crypto::verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms) }
    fn verify_tls13_signature(&self, m: &[u8], c: &rustls::pki_types::CertificateDer<'_>, d: &rustls::DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> { rustls::crypto::verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms) }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> { self.0.signature_verification_algorithms.supported_schemes() }
}

pub struct Message { pub kind: u8, pub id: u32, pub data: Vec<u8>, pub first: Instant, pub last: Instant }
struct Part { k: usize, m: usize, pad: usize, got: Vec<Option<Bytes>>, n: usize, first: Instant, last: Instant, asked: Option<Instant>, t1: Instant, bytes: usize, burst: f64 }
#[derive(Default)]
struct Inbox { ready: VecDeque<Message>, next: HashMap<u8, u32>, held: HashMap<u8, BTreeMap<u32, Message>>, parts: HashMap<(u8, u32), Part>, closed: bool, newest: HashMap<u8, u32>, bulk_at: Option<Instant>, pace: f64 }
#[derive(Clone, Copy)]
pub struct Opts { pub spare: f64, pub copy_after: Duration, pub start_rate: f64 }
impl Default for Opts { fn default() -> Self { Opts { spare: 0.06, copy_after: Duration::from_millis(3), start_rate: 125e6 } } }
#[derive(Default)]
pub struct Stats { pub rebuilt: AtomicU64, pub asked: AtomicU64, pub resent: AtomicU64, pub sent: AtomicU64, pub rate: AtomicU64, pub waiting: AtomicU64 }
struct Shared { inbox: Mutex<Inbox>, bell: Condvar, stats: Stats, kept: Mutex<VecDeque<((u8, u32), Vec<Bytes>)>> }
pub struct Link { rt: Option<tokio::runtime::Runtime>, conn: quinn::Connection, ep: quinn::Endpoint, sh: Arc<Shared>, urgent: tokio::sync::mpsc::UnboundedSender<Bytes>, bulk: tokio::sync::mpsc::UnboundedSender<(bool, Vec<Bytes>)>, ids: Mutex<HashMap<u8, u32>>, o: Opts }

fn packets(kind: u8, id: u32, data: &[u8], spare: f64) -> Vec<Bytes> {
    let k = data.len().div_ceil(SHARD).max(1); let pad = k * SHARD - data.len();
    let m = if k == 1 { 0 } else { ((k as f64 * spare).ceil() as usize).max(2) };
    let mut v = Vec::with_capacity(k + m);
    let mk = |seq: usize, body: &[u8], fill: usize| { let mut b = BytesMut::with_capacity(HEAD + body.len() + fill); b.put_u8(kind); b.put_u8(0); b.put_u32_le(id); b.put_u16_le(seq as u16); b.put_u16_le(k as u16); b.put_u16_le(m as u16); b.put_u16_le(pad as u16); b.put_slice(body); b.put_bytes(0, fill); b.freeze() };
    for q in 0..k { let s = &data[(q * SHARD).min(data.len())..((q + 1) * SHARD).min(data.len())]; v.push(mk(q, s, if k == 1 { 0 } else { SHARD - s.len() })); }
    if m > 0 {
        let mut e = reed_solomon_simd::ReedSolomonEncoder::new(k, m, SHARD).unwrap();
        for p in &v { e.add_original_shard(&p[HEAD..]).unwrap(); }
        for (q, s) in e.encode().unwrap().recovery_iter().enumerate() { v.push(mk(k + q, s, 0)); }
    }
    v
}
fn rebuild(p: &Part) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(p.k * SHARD);
    if p.k == 1 { return p.got[0].as_ref().map(|b| b[HEAD..].to_vec()) }
    if p.got[..p.k].iter().all(|x| x.is_some()) { for q in 0..p.k { out.extend_from_slice(&p.got[q].as_ref().unwrap()[HEAD..]); } }
    else {
        let mut d = reed_solomon_simd::ReedSolomonDecoder::new(p.k, p.m, SHARD).ok()?;
        for (q, s) in p.got.iter().enumerate() { if let Some(s) = s { if q < p.k { d.add_original_shard(q, &s[HEAD..]).ok()? } else { d.add_recovery_shard(q - p.k, &s[HEAD..]).ok()? } } }
        let r = d.decode().ok()?;
        for q in 0..p.k { match &p.got[q] { Some(s) => out.extend_from_slice(&s[HEAD..]), None => out.extend_from_slice(r.restored_original(q)?) } }
    }
    out.truncate(p.k * SHARD - p.pad); Some(out)
}

impl Link {
    /// Over a UDP socket whose path to `peer` is open. The server side waits for the other one.
    pub fn open(sock: UdpSocket, peer: SocketAddr, server: bool, o: Opts) -> Result<Link, String> {
        use std::os::fd::AsRawFd;
        for x in [libc::SO_RCVBUF, libc::SO_SNDBUF] { for v in [8 << 20, 4 << 20, 2 << 20, 1 << 20 as libc::c_int] { if unsafe { libc::setsockopt(sock.as_raw_fd(), libc::SOL_SOCKET, x, &v as *const _ as *const _, 4) } == 0 { break } } }
        sock.set_nonblocking(true).map_err(|e| e.to_string())?;
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(3).enable_all().build().map_err(|e| e.to_string())?;
        let mut t = quinn::TransportConfig::default();
        t.datagram_receive_buffer_size(Some(16 << 20)).datagram_send_buffer_size(16 << 20).keep_alive_interval(Some(Duration::from_millis(500))).max_idle_timeout(Some(Duration::from_secs(10).try_into().unwrap())).congestion_controller_factory(Arc::new(Fixed(64 << 20)));
        let t = Arc::new(t); let es = |e: &dyn std::fmt::Display| e.to_string();
        let (ep, conn) = rt.block_on(async {
            if server {
                let c = rcgen::generate_simple_self_signed(vec!["live".into()]).map_err(|e| es(&e))?;
                let mut sc = quinn::ServerConfig::with_single_cert(vec![c.cert.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(c.key_pair.serialize_der().into())).map_err(|e| es(&e))?; sc.transport_config(t);
                let ep = quinn::Endpoint::new(quinn::EndpointConfig::default(), Some(sc), sock, Arc::new(quinn::TokioRuntime)).map_err(|e| es(&e))?;
                let i = tokio::time::timeout(Duration::from_secs(20), ep.accept()).await.map_err(|_| "nobody connected within 20 s".to_string())?.ok_or("closed")?;
                let conn = i.await.map_err(|e| es(&e))?; Ok::<_, String>((ep, conn))
            } else {
                let pr = Arc::new(rustls::crypto::ring::default_provider());
                let cc = rustls::ClientConfig::builder_with_provider(pr.clone()).with_protocol_versions(&[&rustls::version::TLS13]).map_err(|e| es(&e))?.dangerous().with_custom_certificate_verifier(Arc::new(NoCheck(pr))).with_no_client_auth();
                let mut k = quinn::ClientConfig::new(Arc::new(quinn::crypto::rustls::QuicClientConfig::try_from(cc).map_err(|e| es(&e))?)); k.transport_config(t);
                let ep = quinn::Endpoint::new(quinn::EndpointConfig::default(), None, sock, Arc::new(quinn::TokioRuntime)).map_err(|e| es(&e))?;
                let conn = ep.connect_with(k, peer, "live").map_err(|e| es(&e))?.await.map_err(|e| es(&e))?; Ok((ep, conn))
            }
        })?;
        let sh = Arc::new(Shared { inbox: Mutex::new(Inbox { pace: o.start_rate, ..Default::default() }), bell: Condvar::new(), stats: Stats::default(), kept: Default::default() });
        sh.stats.rate.store(o.start_rate as u64, Relaxed);
        let (utx, mut urx) = tokio::sync::mpsc::unbounded_channel::<Bytes>(); let (btx, mut brx) = tokio::sync::mpsc::unbounded_channel::<(bool, Vec<Bytes>)>();
        // sender: what is urgent at once, the rest paced, a millisecond's worth at a time
        let (c, s) = (conn.clone(), sh.clone());
        rt.spawn(async move {
            let mut q: VecDeque<Bytes> = VecDeque::new(); let mut tick = tokio::time::interval(Duration::from_millis(1)); tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let (mut credit, mut at) = (0f64, Instant::now());
            loop {
                tokio::select! { biased;
                    x = urx.recv() => match x { Some(p) => { s.stats.sent.fetch_add(1, Relaxed); let _ = c.send_datagram(p); } None => return },
                    x = brx.recv() => match x { Some((again, v)) => { if q.is_empty() { credit = credit.max(16.0 * SHARD as f64); at = Instant::now(); } if again { for p in v.into_iter().rev() { q.push_front(p); } } else { q.extend(v) } s.stats.waiting.store(q.iter().map(|p| p.len() as u64).sum(), Relaxed); } None => return },
                    _ = tick.tick(), if !q.is_empty() => {}
                }
                let now = Instant::now(); let rate = s.stats.rate.load(Relaxed) as f64; credit = (credit + (now - at).as_secs_f64() * rate).min((rate * 0.004).max(16.0 * SHARD as f64)); at = now;
                while credit > 0.0 { let Some(p) = q.pop_front() else { break }; credit -= p.len() as f64 + 60.0; s.stats.sent.fetch_add(1, Relaxed); let _ = c.send_datagram(p); }
                s.stats.waiting.store(q.iter().map(|p| p.len() as u64).sum(), Relaxed);
            }
        });
        // receiver, with a clock that asks for what is missing
        let (c, s, u, b) = (conn.clone(), sh.clone(), utx.clone(), btx.clone());
        rt.spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(2)); tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! { biased;
                    d = c.read_datagram() => match d { Ok(d) => s.packet(d, &u, &b), Err(_) => { s.inbox.lock().unwrap().closed = true; s.bell.notify_all(); return } },
                    _ = tick.tick() => s.ask(&u, c.rtt()),
                }
            }
        });
        Ok(Link { rt: Some(rt), conn, ep, sh, urgent: utx, bulk: btx, ids: Default::default(), o })
    }
    /// Queues a message and returns its number (counted per kind).
    pub fn send(&self, kind: u8, data: &[u8]) -> u32 {
        let id = { let mut g = self.ids.lock().unwrap(); let n = g.entry(kind).or_insert(0); *n += 1; *n - 1 };
        let v = packets(kind, id, data, self.o.spare);
        { let mut k = self.sh.kept.lock().unwrap(); k.push_back(((kind, id), v.clone())); let cap = 512; while k.len() > cap { k.pop_front(); } }
        if kind >= URGENT || v.len() == 1 {
            for p in &v { let _ = self.urgent.send(p.clone()); }
            if v.len() == 1 && self.o.spare > 0.0 { let (u, p, d) = (self.urgent.clone(), v[0].clone(), self.o.copy_after); let n = if kind >= STATE { 3 } else { 1 }; self.rt.as_ref().unwrap().spawn(async move { for i in 0..n { tokio::time::sleep(d * (1 << i)).await; let _ = u.send(p.clone()); } }); }
        } else { self.sh.stats.waiting.fetch_add(v.iter().map(|p| p.len() as u64).sum(), Relaxed); let _ = self.bulk.send((false, v)); }
        id
    }
    pub fn recv(&self, wait: Duration) -> Result<Option<Message>, ()> {
        let end = Instant::now() + wait; let mut g = self.sh.inbox.lock().unwrap();
        loop {
            if let Some(m) = g.ready.pop_front() { return Ok(Some(m)) }
            if g.closed { return Err(()) }
            let now = Instant::now(); if now >= end { return Ok(None) }
            g = self.sh.bell.wait_timeout(g, end - now).unwrap().0;
        }
    }
    pub fn stats(&self) -> &Stats { &self.sh.stats }
    /// Bytes of large messages that have not left yet. Skip a frame while there are any: the next one carries its changes too.
    pub fn waiting(&self) -> u64 { self.sh.stats.waiting.load(Relaxed) }
    pub fn rtt(&self) -> Duration { self.conn.rtt() }
    pub fn lost(&self) -> u64 { self.conn.stats().path.lost_packets }
}
impl Drop for Link { fn drop(&mut self) { self.conn.close(0u32.into(), b"bye"); if let Some(rt) = self.rt.take() { rt.block_on(async { let _ = tokio::time::timeout(Duration::from_millis(300), self.ep.wait_idle()).await; }); rt.shutdown_background(); } } }

impl Shared {
    fn packet(&self, d: Bytes, urgent: &tokio::sync::mpsc::UnboundedSender<Bytes>, bulk: &tokio::sync::mpsc::UnboundedSender<(bool, Vec<Bytes>)>) {
        if d.len() < 8 { return }
        let u16_ = |i: usize| u16::from_le_bytes([d[i], d[i + 1]]) as usize; let kind = d[0];
        if kind == RATE { if d.len() >= 9 { let r = u64::from_le_bytes(d[1..9].try_into().unwrap()); self.stats.rate.store(r.clamp(250_000, 250_000_000), Relaxed); } return }
        if kind == ASK {
            let (k, id, n) = (d[1], u32::from_le_bytes(d[2..6].try_into().unwrap()), u16_(6)); let g = self.kept.lock().unwrap();
            if let Some((_, v)) = g.iter().rev().find(|x| x.0 == (k, id)) { let w: Vec<Bytes> = if n == 0 { v.iter().take((u16::from_le_bytes([v[0][8], v[0][9]]) as usize).max(1)).cloned().collect() } else { (0..n).filter_map(|i| if 8 + 2 * i + 2 <= d.len() { v.get(u16_(8 + 2 * i)).cloned() } else { None }).collect() }; self.stats.resent.fetch_add(w.len() as u64, Relaxed); if w.len() <= 16 { for p in w { let _ = urgent.send(p); } } else { let _ = bulk.send((true, w)); } }
            return
        }
        if d.len() < HEAD { return }
        let id = u32::from_le_bytes(d[2..6].try_into().unwrap()); let (seq, k, m, pad) = (u16_(6), u16_(8), u16_(10), u16_(12)); let now = Instant::now();
        if k == 0 || seq >= k + m || k + m > 60_000 || pad >= k * SHARD + 1 || (k > 1 && d.len() != HEAD + SHARD) { return }
        let mut g = self.inbox.lock().unwrap();
        if id < *g.next.get(&kind).unwrap_or(&0) || g.held.get(&kind).is_some_and(|h| h.contains_key(&id)) { return }
        if g.parts.get(&(kind, id)).is_some_and(|p| p.k == 0) { g.parts.remove(&(kind, id)); } // (known to be missing until now)
        let len = d.len(); if kind < URGENT && k > 1 { g.bulk_at = Some(now); } { let n = g.newest.entry(kind).or_insert(id); *n = (*n).max(id); }
        let p = g.parts.entry((kind, id)).or_insert_with(|| Part { k, m, pad, got: vec![None; k + m], n: 0, first: now, last: now, asked: None, t1: now, bytes: 0, burst: 0.0 });
        if p.k != k || p.m != m || p.got[seq].is_some() { return }
        if p.n == 16 { p.burst = p.bytes as f64 / (now - p.first).as_secs_f64().max(1e-5); p.t1 = now; p.bytes = 0; } // (the first 16 leave as one burst: it shows what the link can carry)
        p.got[seq] = Some(d); p.n += 1; p.last = now; p.bytes += len + 60;
        if p.n < k { return }
        let p = g.parts.remove(&(kind, id)).unwrap();
        // Stay just under what the link carries: below, if this message came through slower than it was sent; else up towards what its first burst showed.
        if p.asked.is_none() && p.n >= 40 && kind < URGENT {
            let r = p.bytes as f64 / (p.last - p.t1).as_secs_f64().max(1e-5); let old = g.pace;
            g.pace = if r < 0.93 * g.pace { 0.93 * r } else { (g.pace * 1.25).min((0.93 * p.burst).max(g.pace)) }.clamp(250e3, 250e6);
            if (g.pace - old).abs() > 0.02 * old { let mut b = BytesMut::with_capacity(9); b.put_u8(RATE); b.put_u64_le(g.pace as u64); let _ = urgent.send(b.freeze()); }
        }
        if p.got[..k].iter().any(|x| x.is_none()) { self.stats.rebuilt.fetch_add(1, Relaxed); }
        let Some(data) = rebuild(&p) else { return };
        let msg = Message { kind, id, data, first: p.first, last: now };
        if kind >= STATE { g.next.insert(kind, id + 1); g.parts.retain(|x, _| x.0 != kind || x.1 > id); g.ready.push_back(msg); drop(g); self.bell.notify_all(); return }
        g.held.entry(kind).or_default().insert(id, msg);
        loop { let n = *g.next.entry(kind).or_insert(0); let Some(m) = g.held.get_mut(&kind).and_then(|h| h.remove(&n)) else { break }; g.ready.push_back(m); *g.next.get_mut(&kind).unwrap() += 1; }
        drop(g); self.bell.notify_all();
    }
    /// Asks again for packets that should have been here: nothing new for a while, or a later message of the kind is already complete.
    fn ask(&self, urgent: &tokio::sync::mpsc::UnboundedSender<Bytes>, rtt: Duration) {
        let now = Instant::now(); let mut g = self.inbox.lock().unwrap(); if g.parts.is_empty() && g.held.values().all(|h| h.is_empty()) { return }
        let mut want: Vec<(u8, u32, Vec<u16>)> = vec![];
        let Inbox { parts, newest, bulk_at, .. } = &mut *g; let ms = Duration::from_millis; let silent = bulk_at.is_none_or(|t| now - t > ms(10));
        for ((kind, id), p) in parts.iter_mut() {
            if *kind >= STATE && p.k <= 1 { continue }
            let quiet = now - p.last; let overtaken = newest.get(kind).is_some_and(|n| n > id);
            let due = match p.asked { None if *kind >= URGENT || p.k <= 1 => quiet > ms(6), None => quiet > ms(4) && (overtaken || silent), Some(t) => now - t > rtt + ms(12) && quiet > ms(10) };
            if due { p.asked = Some(now); let need = p.k - p.n; want.push((*kind, *id, (0..p.k + p.m).filter(|q| p.got[*q].is_none()).take((need + 1 + need / 8).min(550)).map(|q| q as u16).collect())); }
        }
        // messages of which not one packet arrived, though a later one did
        let gaps: Vec<(u8, u32)> = g.held.iter().filter_map(|(k, h)| h.keys().next().map(|first| (*k, *g.next.get(k).unwrap_or(&0), *first))).flat_map(|(k, a, b)| (a..b).map(move |i| (k, i))).filter(|x| !g.parts.contains_key(x)).collect();
        for (k, i) in gaps { g.parts.insert((k, i), Part { k: 0, m: 0, pad: 0, got: vec![], n: 0, first: now, last: now - Duration::from_millis(3), asked: None, t1: now, bytes: 0, burst: 0.0 }); }
        drop(g);
        for (k, id, v) in want { self.stats.asked.fetch_add(1, Relaxed); let mut b = BytesMut::with_capacity(8 + 2 * v.len()); b.put_u8(ASK); b.put_u8(k); b.put_u32_le(id); b.put_u16_le(v.len() as u16); for q in v { b.put_u16_le(q); } let _ = urgent.send(b.freeze()); }
    }
}

// ---- C interface, for Swift and for Python's ctypes
#[repr(C)]
pub struct LnInfo { pub kind: u32, pub id: u32, pub len: u64, pub took_us: u64 }
/// # Safety: `fd` is a bound UDP socket given away by the caller; `peer` is "ip:port".
#[no_mangle]
pub unsafe extern "C" fn ln_open(fd: i32, peer: *const std::ffi::c_char, server: i32) -> *mut Link {
    use std::os::fd::FromRawFd;
    let Ok(Ok(p)) = std::ffi::CStr::from_ptr(peer).to_str().map(|s| s.parse()) else { return std::ptr::null_mut() };
    match Link::open(UdpSocket::from_raw_fd(fd), p, server != 0, Opts::default()) { Ok(l) => Box::into_raw(Box::new(l)), Err(e) => { eprintln!("livenet: {e}"); std::ptr::null_mut() } }
}
/// # Safety: `l` from ln_open, `data` readable for `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn ln_send(l: *const Link, kind: u32, data: *const u8, len: u64) -> u32 { (*l).send(kind as u8, std::slice::from_raw_parts(data, len as usize)) }
/// The next message into `buf`: 1 got one, 0 none within `wait_us`, -1 closed, -2 `buf` too small (the message is dropped).
/// # Safety: `buf` writable for `cap` bytes, `info` valid.
#[no_mangle]
pub unsafe extern "C" fn ln_recv(l: *const Link, buf: *mut u8, cap: u64, wait_us: u64, info: *mut LnInfo) -> i32 {
    match (*l).recv(Duration::from_micros(wait_us)) { Err(()) => -1, Ok(None) => 0, Ok(Some(m)) => { *info = LnInfo { kind: m.kind as u32, id: m.id, len: m.data.len() as u64, took_us: (m.last - m.first).as_micros() as u64 }; if m.data.len() as u64 > cap { return -2 } std::ptr::copy_nonoverlapping(m.data.as_ptr(), buf, m.data.len()); 1 } }
}
/// # Safety: `l` from ln_open.
#[no_mangle]
pub unsafe extern "C" fn ln_waiting(l: *const Link) -> u64 { (*l).waiting() }
/// What the link carries upwards, bytes a second, as far as it has been measured.
/// # Safety: `l` from ln_open.
#[no_mangle]
pub unsafe extern "C" fn ln_rate(l: *const Link) -> u64 { (*l).stats().rate.load(Relaxed) }
/// # Safety: `l` from ln_open.
#[no_mangle]
pub unsafe extern "C" fn ln_rtt_us(l: *const Link) -> u64 { (*l).rtt().as_micros() as u64 }
unsafe fn text<'a>(p: *const std::ffi::c_char) -> &'a str { std::ffi::CStr::from_ptr(p).to_str().unwrap_or("") }
fn give(r: Result<Option<Link>, String>) -> *mut Link { match r { Ok(Some(l)) => Box::into_raw(Box::new(l)), Ok(None) => std::ptr::null_mut(), Err(e) => { eprintln!("livenet: {e}"); std::ptr::null_mut() } } }
/// Opens the direct path to the server that waits behind `relay` ("host:port") and connects. NULL if that fails (the reason is on stderr).
/// # Safety: a C string.
#[no_mangle]
pub unsafe extern "C" fn ln_connect(relay: *const std::ffi::c_char) -> *mut Link { give(path::connect(text(relay), Opts::default()).map(Some)) }
/// The direct round trip to a server in microseconds, -1 if the path does not open.
/// # Safety: a C string.
#[no_mangle]
pub unsafe extern "C" fn ln_probe(relay: *const std::ffi::c_char) -> i64 { match path::probe(text(relay)) { Ok(v) => v as i64, Err(e) => { eprintln!("livenet: {e}"); -1 } } }
/// # Safety: trivial.
#[no_mangle]
pub unsafe extern "C" fn ln_listen(port: u16) -> *mut path::Listener { match path::Listener::new(port, Opts::default()) { Ok(l) => Box::into_raw(Box::new(l)), Err(e) => { eprintln!("livenet: {e}"); std::ptr::null_mut() } } }
/// The next session within `wait_ms`, or NULL. Probes are answered on the way.
/// # Safety: `l` from ln_listen.
#[no_mangle]
pub unsafe extern "C" fn ln_accept(l: *const path::Listener, wait_ms: u64) -> *mut Link { give(Ok((*l).accept(Duration::from_millis(wait_ms)))) }
/// # Safety: `l` from ln_open, not used afterwards.
#[no_mangle]
pub unsafe extern "C" fn ln_close(l: *mut Link) { drop(Box::from_raw(l)) }
