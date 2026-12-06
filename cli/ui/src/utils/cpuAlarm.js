/* cpuAlarm.js — the CPU meter's colour: green for a working box, red only when
 * it is genuinely saturated.
 *
 * Owner, 2026-11-30: "and when u work add cpu warning alarm to know when to fix
 * high loads cpu etc or when to work light".
 * Owner, 2026-12-07: "fix our cli cpu meter dont want it red unless over 75%
 * anything else green smooth" — ONE line at 75 %, two states, no yellow band and
 * no load-ratio detour. A box that is fine is green; only a saturated one is red.
 *
 * One reading drives both the level and the flag, and they can never disagree
 * because both are computed here from the same numbers:
 *
 *   cpuLevel()     one of hot / light / unknown — the headline
 *   cpuBadge()     the short flag the header row carries (⚠ CPU HOT / ✓ light),
 *                  so the state is visible at a glance while working
 *
 * Nothing here writes into the transcript (owner, 2026-11-30: "make work
 * silently not show in others clis mine users while agent is working"; "leave
 * the light heavy badge up top in cli"). The badge is the only CLI surface;
 * the alerting and the CPU cutting run in the server's background guard
 * (server/src/cpuGuard.js), which logs privately and messages the owner —
 * never a CLI session, the owner's or anyone else's.
 *
 * SMOOTH, not jumpy: entering red takes MORE than 75 %, leaving it takes 68 % or
 * less (hysteresis), the hook that drives this module (`useCpuAlarm.js`)
 * requires the new state to hold for `confirmSamples` samples before the badge
 * changes, and the percentage itself is already an EMA (useHostStats glides 45 %
 * of each new sample). A one-second spike is therefore smoothed away instead of
 * flashing the header, and a box hovering on the line cannot flap red/green.
 *
 * Load is no longer part of this decision (owner, 2026-12-07: "dont want it red
 * unless over 75%") — the load average has its own cell in the Host panel, and a
 * high load with an idle CPU (iowait) is the server guard's business, which
 * alerts the owner privately. The header is a meter, not an alarm.
 *
 * Nothing here guesses (§10, §13): a value that was not measured is never read
 * as a zero, and a machine with no reading at all is `unknown`, which draws no
 * badge. Where Windows has no real load average, the CPU percentage decides
 * alone — which is all this module reads now.
 */

export const CPU_ALARM = Object.freeze({
  // Red only ABOVE this reading (owner, 2026-12-07: "over 75%").
  hotPct: 75,
  // Red leaves only at or below this, so a box sitting on the line is stable.
  coolPct: 68,
  // Consecutive samples a new state must hold before the badge changes.
  confirmSamples: 2,
});

const num = (v) => {
  const n = Number(v);
  return v == null || !Number.isFinite(n) ? null : n;
};

/** Is this reading red? `prevLevel` is only used to apply the exit threshold, so
 *  a box that was red and dips slightly is not flipped back on one sample. */
export function isHot(host, prevLevel = null) {
  const cpu = num(host && host.cpuPct);
  if (cpu == null) return false;
  const wasHot = prevLevel === 'hot';
  return cpu > (wasHot ? CPU_ALARM.coolPct : CPU_ALARM.hotPct);
}

/** The state this reading is in: hot / light / unknown. */
export function cpuLevel(host, prevLevel = null) {
  const cpu = num(host && host.cpuPct);
  if (cpu == null) return 'unknown';
  return isHot(host, prevLevel) ? 'hot' : 'light';
}

/** The short flag the header row carries. `null` only for a machine that had no
 *  reading at all — a box that was measured always gets a truthful colour. */
export function cpuBadge(level) {
  switch (level) {
    case 'hot':
      return { glyph: '⚠', label: 'CPU HOT', fg: 'red', bold: true, text: '⚠ CPU HOT' };
    // Not produced by cpuLevel any more (two states only). Kept so a caller
    // still passing it renders a warning rather than nothing at all.
    case 'busy':
      return { glyph: '◔', label: 'busy', fg: 'yellow', bold: false, text: '◔ busy' };
    case 'light':
      return { glyph: '✓', label: 'light', fg: 'green', bold: false, text: '✓ light' };
    default:
      return null;
  }
}

export default cpuLevel;
