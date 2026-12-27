import AppKit
import Carbon.HIToolbox

/// Everything RIL can express, and much that it cannot, through the same path as in a session (parser, check, hands; off the main thread, inside the running app) into a test window.
enum Fuzz {
    static func programs(_ count: Int) -> [String] {
        var g = SystemRandomNumberGenerator(); func n(_ a: Int, _ b: Int) -> Int { Int.random(in: a...b, using: &g) }; func pick<T>(_ v: [T]) -> T { v.randomElement(using: &g)! }
        let named = Array(Hands.codes.keys).sorted() + ["F13", "Caps_Lock", "Return", "BackSpace", "Page_Down"], mods = Array(Hands.modifiers.keys).sorted()
        var out = named.map { "«key!\($0)»" } + mods.map { "«key!\($0),a»" }
        for c in "abcdefghijklmnopqrstuvwxyzABCXYZ0123456789-=[];',./`!@#$%^&*()_+{}|:<>?~ éñüß中🙂" { out.append("«key!cmd,\(c)»"); out.append("«key!\"\(c)\"»"); out.append("«key!ctrl,shift,\"\(c)\"»") }
        for t in ["", "é — “quotes” «x»", "🙂👩‍👩‍👧‍👦🇺🇸", "line one\\nline two\\ttab", "a \\\"quoted\\\" word", "back\\\\slash", "\\u00abx\\u00bb", "\\ud83d\\ude42", "\\uZZZZ", String(repeating: "long text ", count: 300), "中文输入", "e\u{301}\u{302}"] { out.append("«type!\"\(t)\">key!Return»") }
        out += ["«click!»", "«right!»", "«click!1»", "«click!1,2,3»", "«click!x,y»", "«click!582,912!»", "«click!-5,2000»", "«click!1e99,nan»", "«click!inf,0»", "«click!0x10,5»", "«drag!1,2,3,4»", "«drag!1,2»", "«scroll!-3»", "«scroll!99999999999,5,5»", "«scroll!1.5,5,5»", "«scroll!nan»", "«double!5,5,(shift,)»", "«click!5,5,(foo,)»", "«click!5,5,(shift»", "«key!»", "«key!,»", "«key!nothing»", "«wait!1»", "«pause!1»", "«answer!\"x\"»", "«»", "««click!1,2»»", "»«", "«type!\"never closed", "«type!\"x\" y>key!a»", "«click!5,5>»", "«>>>»", "«move!500,500>double!500,500>triple!1,1>middle!9,9»", "text before «noop!» text after"]
        let parts = ["click!", "right!", "double!", "drag!", "scroll!", "key!", "type!", "noop!", "done!", "5", "999", "1000", "-1", ",", ">", "»", "«", "\"", "(", ")", "\\", "\\n", "\\u12", "cmd", "shift", "a", " ", "é", "🙂", "!", ".", "\n"]
        for _ in 0..<count { out.append("«" + (0..<n(1, 14)).map { _ in pick(parts) }.joined() + pick(["»", "", "»»"])) }
        return out
    }
    static func run(pid: pid_t, area: CGRect, count: Int, done: @escaping () -> Void) {
        let hands = Hands(area: { area }, pid: pid)
        Thread.detachNewThread {
            if args.contains("--as-before") { print("asking for the keyboard layout off the main thread, as before"); _ = TISCopyCurrentASCIICapableKeyboardLayoutInputSource(); print("survived") }
            var steps = 0, refused = 0, left = 0; let lock = NSLock(), P = programs(count), t0 = Clock.ms()
            for p in P { var r = RilReader(), i = p.startIndex                                // in pieces of any size, as tokens come
                while i < p.endIndex { let j = p.index(i, offsetBy: Int.random(in: 1...5), limitedBy: p.endIndex) ?? p.endIndex
                    for s in r.feed(p[i..<j]) { steps += 1; if Hands.problem(s) != nil { refused += 1; continue }; if case .event("drag", _, _) = s, steps % 5 != 0 { continue }; lock.lock(); left += 1; lock.unlock(); hands.run(s) { _ in lock.lock(); left -= 1; lock.unlock() } }; i = j } }
            while true { lock.lock(); let l = left; lock.unlock(); if l == 0 { break }; usleep(20_000) }
            print("\(P.count) programs, \(steps) steps, \(refused) refused with a reason, the rest carried out, in \(Int(Clock.ms() - t0)) ms; no crash"); done()
        }
    }
}
