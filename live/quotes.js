// Daily motivation — seeded by day so the same quote stays all day, changes daily.
// Universal, personal-data-free — works for any user, anywhere in the world.
const QUOTES = [
  "You don't need motivation. You need to remember who you already are.",
  "Build it ugly. Ship it. Then make it beautiful — not the other way.",
  "Ship first, refine after. Your competitor isn't building — you are.",
  "Every line you write is a message to your future self: I didn't quit.",
  "The grind you do today is the story you'll tell later. Make it good.",
  "No one is coming to save you — that's not sad, it's freedom.",
  "Every day you don't ship is a day someone who needs it waits.",
  "Start before you're ready. Ready is a feeling that arrives after you begin.",
  "Small steps every day beat big leaps once in a while.",
  "Done is better than perfect. Perfect never ships.",
  "You've survived 100% of your worst days. The odds are on your side.",
  "Discipline is choosing what you want most over what you want now.",
  "The work you avoid is usually the work that matters.",
  "Progress, not perfection. Momentum, not motivation.",
  "Your future self is built by what you do right now.",
  "Consistency is the quiet superpower nobody talks about.",
  "Focus is saying no to a hundred good things.",
  "You don't rise to your goals — you fall to your systems. Build good ones.",
  "The best time to start was yesterday. The second best is now.",
  "Keep going. Everything you want is on the other side of consistent.",
];

export function getDailyQuote() {
  const dayIndex = Math.floor(Date.now() / 86400000); // changes daily
  return QUOTES[dayIndex % QUOTES.length];
}
