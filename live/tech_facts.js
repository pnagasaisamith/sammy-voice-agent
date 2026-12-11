const FACTS = [
  "The first bug was a real moth found in Harvard's Mark II computer in 1947.",
  "Git was created by Linus Torvalds in just 10 days in 2005.",
  "Python was named after Monty Python's Flying Circus, not the snake.",
  "The first computer programmer was Ada Lovelace in the 1840s.",
  "JavaScript was written in 10 days by Brendan Eich in 1995.",
  "Stack Overflow was created because Joel Spolsky and Jeff Atwood were tired of the same questions.",
  "Linux kernel has over 27 million lines of code contributed by thousands of developers.",
  "The average developer types 40–60 WPM. Speed matters less than thinking.",
  "95% of developers use Stack Overflow. Even the ones who write Stack Overflow.",
  "Node.js was created by Ryan Dahl in 2009. One guy. Changed backend forever.",
  "React was created internally at Facebook in 2011 before open-sourcing in 2013.",
  "The term 'open source' was coined in 1998. Before that it was just... software.",
  "Amazon started as an online bookstore in Jeff Bezos's garage in 1994.",
  "WhatsApp had 55 engineers serving 900M users when Facebook acquired it for $19B.",
  "Instagram was built by 13 people when it was sold to Facebook for $1B.",
];

export function getRandomTechFact() {
  return FACTS[Math.floor(Math.random() * FACTS.length)];
}
