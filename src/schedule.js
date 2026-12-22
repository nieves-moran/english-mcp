// Review rules. A right answer pushes the next review further away; a wrong
// one brings the item back tomorrow. Three right answers in a row, each on a
// different day, means "mastered". Mastered items still return for a check.
export const MASTERED_AT = 3;
const DAYS_AFTER_STREAK = [1, 2, 5, 30, 60, 120];

export function schedule({ streak, correct, alreadyPracticedToday }) {
  if (!correct) return { streak: 0, days: 1, advanced: true };
  // Only the first try of the day can move an item forward, so repeating the
  // same answer five times in one sitting doesn't count as five days.
  if (alreadyPracticedToday) return { streak, days: null, advanced: false };
  const next = streak + 1;
  return { streak: next, days: DAYS_AFTER_STREAK[Math.min(next, DAYS_AFTER_STREAK.length - 1)], advanced: true };
}
