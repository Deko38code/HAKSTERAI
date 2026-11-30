/* useCpuAlarm — turns the host reading into a confirmed CPU level.
 *
 * Owner, 2026-11-30: "and when u work add cpu warning alarm to know when to fix
 * high loads cpu etc or when to work light".
 * Owner, 2026-11-30 (amended): "the new cpu guard make work silently not show
 * in others clis mine users while agent is working do alerting and cutting cpu
 * in background not in cli leave the light heavy badge up top in cli".
 *
 * So this hook does ONE thing now: it confirms the state and hands it to the
 * header badge (⚠ CPU HOT / ◔ busy / ✓ light). It writes NOTHING into the
 * transcript — not on the way up, not on the way down. The alerting and the
 * CPU cutting live in the server's background guard (`server/src/cpuGuard.js`),
 * which logs to logs/cpu-guard.log and messages the owner privately; a CLI
 * session, the owner's or a user's, never sees a CPU line it did not ask for.
 *
 * Why its own interval: useHostStats publishes a sample only when a displayed
 * value CHANGED (that is what keeps an idle box from re-rendering every second).
 * A box that climbs to 95 % and stays there therefore republishes nothing, so
 * counting "consecutive samples" off the hook's pushes would never reach the
 * confirmation threshold and the badge would never turn red. This hook re-reads
 * the latest reading once a second instead, so a sustained state is confirmed
 * regardless of whether the number moved.
 *
 * Returns the confirmed level, which the header badge renders. Display only:
 * it starts no process, changes no priority and writes no file (§0, §37, §45).
 */
import { useEffect, useRef, useState } from 'react';
import { CPU_ALARM, cpuLevel } from '../utils/cpuAlarm.js';

export default function useCpuAlarm(host, intervalMs = 1000) {
  const [level, setLevel] = useState('unknown');
  const hostRef = useRef(null);
  const levelRef = useRef('unknown');
  const pendingRef = useRef(null);   // { level, count } — the state being confirmed

  // Keep the newest reading without re-arming the interval on every tick.
  useEffect(() => { hostRef.current = host || null; }, [host]);

  useEffect(() => {
    const evaluate = () => {
      const h = hostRef.current;
      if (!h) return;
      const prev = levelRef.current;
      const next = cpuLevel(h, prev);
      if (next === prev) {
        pendingRef.current = null;
        return;
      }
      const p = pendingRef.current;
      if (!p || p.level !== next) {
        pendingRef.current = { level: next, count: 1 };
        return;
      }
      p.count += 1;
      if (p.count < CPU_ALARM.confirmSamples) return;

      // Confirmed: a real state change, not a spike. Publish it to the badge
      // and say nothing else — the alarm belongs to the background guard.
      pendingRef.current = null;
      levelRef.current = next;
      setLevel(next);
    };

    evaluate();
    const t = setInterval(evaluate, Math.max(250, Number(intervalMs) || 1000));
    // Timer housekeeping must never hold the process open by itself.
    try {
      if (typeof t.unref === 'function') t.unref();
    } catch {
      /* ignore */
    }
    return () => clearInterval(t);
    // `host` is intentionally not a dependency: the newest reading arrives via
    // hostRef, so a change to it must not restart the confirmation window.
  }, [intervalMs]);

  return level;
}
