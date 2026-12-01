import { EventEmitter } from "events";

// Services announce changes here; the Discord side (tournament/discord.js) listens and
// DMs captains / refreshes the sign-up and standings messages. This keeps the services
// free of Discord code, so the panel and slash commands trigger the same follow-ups.
//
//   "team"     { tournament, team, status, reason }   a team's status changed
//   "request"  { tournament, team, approved }          a roster edit was reviewed
//   "changed"  { tournament }                          counts/status changed: refresh sign-up message
//   "results"  { tournament, stageId }                 results or visibility changed
//   "visibility" { tournament }                        public / private channels or test viewers changed
//   "captainRole" { tournament }                       captain role setting changed: move grants
//   "registration" { tournament, action }             registration opened / closed: announce it
//   "schedule" { tournament }                          the schedule changed: refresh the information message
//   "vip"      { tournament }                          VIP prices / places / tickets changed: refresh the VIP embed
//   "roster"   { tournament, team }                    a roster was edited directly (captain may have changed)
//   "stageReady"    { tournament, stageId }            a stage's groups were drawn: build their Discord space
//   "stageFinished" { tournament, stageId }            a stage ended: remove its group roles / channels
//   "spacesObsolete" { tournament, spaces }            a redraw dropped these role / channel / category IDs
export const tournamentEvents = new EventEmitter();

export function emit(name, payload) {
    // Listener errors must never break the action that triggered them.
    try {
        tournamentEvents.emit(name, payload);
    } catch (error) {
        console.error(`[tournament] "${name}" listener failed:`, error);
    }
}
