// Simple countdown timer utility used by index.js's focus/study-session flows.

// Set a timer and notify when done
export function setTimer(seconds, label, onDone) {
  setTimeout(() => {
    onDone(`⏰ Timer done: ${label}`);
  }, seconds * 1000);
}

// Parse timer from text: "set a 25 minute timer"
export function parseTimer(input) {
  const match = input.match(/(\d+)\s*(min(?:ute)?s?|hour?s?|sec(?:ond)?s?)/i);
  if (!match) return null;
  const amount = parseInt(match[1]);
  const unit = match[2].toLowerCase();
  let seconds = amount;
  if (unit.startsWith('min')) seconds = amount * 60;
  if (unit.startsWith('hour') || unit === 'h') seconds = amount * 3600;
  return { seconds, label: `${amount} ${unit}` };
}
