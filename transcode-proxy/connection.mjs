// The one connection the IPTV account allows, and who holds it.
//
// Every allowed host is the provider under one name or another, and the account
// allows one connection (player_api says max_connections 1, checked 2026-10-23), so
// the newest film wins and the older ones are stopped. Two films that both stay open
// only starve each other: the provider closes one, both reconnect, and on Bion
// 2026-10-24 the film that had closed a minute earlier kept the next one from ever
// showing a frame. The player lets go of a closed film, but a page that dies or a
// phone that sleeps never says goodbye.
//
// What holds the connection is a stream: an ffmpeg that reads a film (/transcode, an
// HLS session), or a response that passes the film's own bytes on (/raw, for mpv on
// the kiosk). `sid` is the player's playback id. A playback that lost the connection
// to another is remembered as displaced: a web player asks GET /displaced before it
// fetches the rest instead of taking the connection back, and /raw refuses it, because
// mpv reconnects by itself. Two players that stayed open used to take it from each
// other for as long as both played.

const DISPLACED_KEEP_MS = 10 * 60_000

/**
 * @param {object} [o]
 * @param {(line: string) => void} [o.log]
 * @param {() => number} [o.now]
 */
export function createProviderConnection(o = {}) {
  const log = o.log ?? ((line) => process.stderr.write(line + '\n'))
  const now = o.now ?? Date.now
  /** @type {Set<{ sid: string, running: () => boolean, stop: () => void }>} */
  const streams = new Set()
  /** Playback id → when another playback took its connection. */
  const displaced = new Map()

  /** Stops whatever holds the connection, for the playback `sid` that is about to. */
  function take(sid) {
    const at = now()
    for (const [s, since] of displaced) if (at - since > DISPLACED_KEEP_MS) displaced.delete(s)
    for (const stream of streams) {
      if (!stream.running()) continue
      // A seek or an audio switch replaces the playback's own stream; that is no loss.
      const own = Boolean(sid) && stream.sid === sid
      log(own
        ? '[provider] the same film asks again — its older stream is stopped'
        : '[provider] a newer film takes the connection — stopping the older one')
      stream.stop()
      if (stream.sid && !own) displaced.set(stream.sid, at)
    }
    streams.clear()
    if (sid) displaced.delete(sid)
  }

  /** Registers a stream as holding the connection. Returns what to call when it is over. */
  function hold(stream) {
    streams.add(stream)
    return () => { streams.delete(stream) }
  }

  /** The same for an ffmpeg: running until it exits, stopped by SIGKILL. */
  function holdProcess(proc, sid) {
    const release = hold({
      sid,
      running: () => proc.exitCode === null && proc.signalCode === null,
      stop: () => { proc.kill('SIGKILL') },
    })
    proc.on('exit', release)
  }

  return {
    take,
    hold,
    holdProcess,
    /** Whether a newer film took this playback's connection. */
    isDisplaced: (sid) => displaced.has(sid),
  }
}
