/* useCpuAlarm — turns the host reading into a confirmed state plus one alarm.
 *
 * Owner, 2026-11-30: "and when u work add cpu warning alarm to know when to fix
 * high loads cpu etc or when to work light".
 *
 * Why its own interval: useHostStats publishes a sample only when a displayed
 * value CHANGED (that is what keeps an idle box from re-rendering every second).
 * A box that climbs to 95 % and stays there therefore republishes nothing, so
 * counting "consecutive samples" off the hook's pushes would never reach the
 * confirmation threshold and the alarm would never fire. This hook re-reads the
 * latest reading once a second instead, so a sustained state is confirmed
 * regardless of whether the number moved.
 *
 * Returns the confirmed level, which the header badge renders, so the flag and
 * the transcript sentence always describe the same state.
 */
import { useEffect, useRef, useState } from 'react';
import { CPU_ALARM, cpuAlarmText, cpuLevel } from '../utils/cpuAlarm.js';

export default function useCpuAlarm(host, note, intervalMs = 1000) {
  const [level, setLevel] = useState('unknown');
  const hostRef = useRef(null);
  const levelRef = useRef('unknown');
  const pendingRef = useRef(null);   // { level, count } — the state being confirmed
  const lastAlarmRef = useRef(0);    // when the last hot alarm was written
  const noteRef = useRef(note);
  noteRef.current = note;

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

      // Confirmed: this is a real state change, not a spike.
      pendingRef.current = null;
      levelRef.current = next;
      setLevel(next);

      const say = noteRef.current;
      if (typeof say !== 'function') return;
      const now = Date.now();
      if (next === 'hot') {
        if (now - lastAlarmRef.current >= CPU_ALARM.alarmCooldownMs) {
          lastAlarmRef.current = now;
          const text = cpuAlarmText('hot', h);
          if (text) say(text, 'warn');
        }
      } else if (prev === 'hot') {
        const text = cpuAlarmText('cooled', h);
        if (text) say(text, 'notice');
      }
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
  }, [intervalMs]);

  return level;
}
