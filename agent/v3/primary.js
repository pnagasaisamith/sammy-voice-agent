// Only the real Sammy (the one on its usual port) may take the microphone and the phone link. Preview and test copies of the
// server used to grab both: on 2026-12-08 a copy on port 8788 held the "I am listening" lock without listening, so
// "Hey Sammy" did nothing, and it was also answering the phone address.
export function isPrimarySammy(port = Number(process.env.PORT) || 8787, env = process.env) {
  return Number(port || 8787) === (Number(env.SAMMY_MAIN_PORT) || 8787);
}
