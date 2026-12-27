//! Exercise the same Link API as the server without a public relay or a GPU.
use livenet::{Link, Message, Opts};
use std::net::UdpSocket;
use std::time::Duration;

fn receive(link: &Link) -> Message {
    link.recv(Duration::from_secs(10))
        .expect("connection closed")
        .expect("timed out waiting for a message")
}

#[test]
fn frames_control_and_streamed_actions_round_trip() {
    let a = UdpSocket::bind("127.0.0.1:0").unwrap();
    let b = UdpSocket::bind("127.0.0.1:0").unwrap();
    let (local, peer) = (a.local_addr().unwrap(), b.local_addr().unwrap());
    let start_server = std::thread::spawn(move || Link::open(b, local, true, Opts::default()));
    let client = Link::open(a, peer, false, Opts::default()).unwrap();
    let server = start_server.join().unwrap().unwrap();

    // A multi-packet image followed by a one-packet control message.
    let frame: Vec<_> = (0..180_000).map(|i| (i * 19) as u8).collect();
    let first = client.send(1, &frame);
    let message = receive(&server);
    assert_eq!((message.kind, message.id), (1, first));
    assert_eq!(message.data, frame);
    let ctrl = client.send(132, b"stop");
    let message = receive(&server);
    assert_eq!((message.kind, message.id), (132, ctrl));
    assert_eq!(message.data, b"stop");

    // A streamed response can coalesce. Its final state must always arrive.
    let partial = server.send(193, "«click!".as_bytes());
    let final_id = server.send(193, "«click!511,413»".as_bytes());
    let mut actions = receive(&client);
    if actions.id == partial {
        assert_eq!(actions.data, "«click!".as_bytes());
        actions = receive(&client);
    }
    assert_eq!((actions.kind, actions.id), (193, final_id));
    assert_eq!(actions.data, "«click!511,413»".as_bytes());
}
