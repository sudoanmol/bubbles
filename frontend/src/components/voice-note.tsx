import type { Voice } from 'backend/protocol'
import { CircleAlertIcon, PauseIcon, PlayIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { cn } from '@/lib/cn'
import { mediaSrc } from '@/lib/upload'

/** "0:07": a length in milliseconds as minutes and seconds. */
export const clock = (ms: number) => {
  const s = Math.floor(ms / 1000)

  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// One voice message plays at a time: starting another pauses this one.
let playing: HTMLAudioElement | undefined

/**
 * Plays a voice message, loading it on first play. `at` is how far in it is, in milliseconds; `seek` jumps there and
 * plays from it. Positions come from the stored length, not the file's: a recording's own duration can be unknown.
 * ponytail: a WebM recording (Firefox) may not seek, as MediaRecorder writes it without an index; it plays from the start.
 */
export function usePlayer(voice: Voice) {
  const audio = useRef<HTMLAudioElement>(null)
  const [on, setOn] = useState(false)
  const [at, setAt] = useState(0)
  const [failed, setFailed] = useState(false)

  // Gone from the screen: stop, and don't leave the next one to pause a player nobody can see.
  useEffect(
    () => () => {
      audio.current?.pause()

      if (playing === audio.current) playing = undefined
    },
    []
  )

  const load = () => {
    if (audio.current) return audio.current
    const a = new Audio(mediaSrc(voice.key))
    a.ontimeupdate = () => setAt(a.currentTime * 1000)
    a.onplay = () => setOn(true)
    a.onpause = () => setOn(false)
    a.onended = () => setAt(0)
    audio.current = a

    return a
  }

  const play = (a: HTMLAudioElement) => {
    if (playing !== a) playing?.pause()
    playing = a
    setFailed(false)
    a.play().catch((error) => {
      // Paused again before it started.
      if (error instanceof DOMException && error.name === 'AbortError') return
      // Not this browser's format, or the network: the next press starts over with a fresh player.
      audio.current = null
      setFailed(true)
    })
  }

  return {
    on,
    at,
    failed,
    toggle() {
      const a = load()

      if (a.paused) play(a)
      else a.pause()
    },
    seek(ms: number) {
      const a = load()
      const to = Math.min(Math.max(ms, 0), voice.ms)
      a.currentTime = to / 1000
      setAt(to)
      play(a)
    },
  }
}

/** A round play/pause button, colored by the caller. */
export function PlayButton({
  on,
  failed,
  onClick,
  className,
}: {
  on: boolean
  failed: boolean
  onClick: () => void
  className: string
}) {
  const label = failed
    ? "Couldn't play this voice message. Try again"
    : on
      ? 'Pause voice message'
      : 'Play voice message'

  return (
    <button
      type="button"
      aria-label={label}
      title={failed ? label : undefined}
      onClick={onClick}
      className={cn('flex size-10 shrink-0 items-center justify-center rounded-full', className)}
    >
      {failed ? (
        <CircleAlertIcon className="size-4 text-danger" strokeWidth={2.5} />
      ) : on ? (
        <PauseIcon className="size-4 fill-current" strokeWidth={0} />
      ) : (
        <PlayIcon className="size-4 translate-x-px fill-current" strokeWidth={0} />
      )}
    </button>
  )
}

/**
 * A voice message's waveform as a seek bar: a native range input lies invisibly over the bars, so tapping, dragging
 * and the arrow keys (a second each) all jump. Bars before the playhead are `played`, the rest `rest`; before it
 * starts, all of them are `played`. Its full width is three pixels for each bar and each gap, and it narrows to fit a
 * phone, bars and gaps alike.
 */
export function Waveform({
  voice,
  at,
  started,
  onSeek,
  played,
  rest,
  className,
}: {
  voice: Voice
  at: number
  started: boolean
  onSeek: (ms: number) => void
  played: string
  rest: string
  className?: string
}) {
  const reached = (at / voice.ms) * voice.peaks.length

  return (
    <div
      className={cn(
        'relative flex h-7 w-[285px] max-w-full min-w-0 items-center justify-between rounded-sm outline-offset-4 has-focus-visible:outline-2 has-focus-visible:outline-current',
        className
      )}
    >
      {voice.peaks.map((peak, i) => (
        <span
          key={i}
          style={{ height: 4 + (peak / 100) * 20, width: `${100 / (2 * voice.peaks.length - 1)}%` }}
          className={cn('min-w-px rounded-full', started && i >= reached ? rest : played)}
        />
      ))}
      <input
        type="range"
        aria-label="Position"
        aria-valuetext={`${clock(at)} of ${clock(voice.ms)}`}
        min={0}
        max={voice.ms}
        step={1000}
        value={at}
        onChange={(e) => onSeek(Number(e.target.value))}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
      />
    </div>
  )
}

/**
 * A voice message in the chat (Paper: "Voice recording"): play, its waveform from the levels stored at record time
 * (so nothing downloads until you press play), and its length, or how far in it is once started.
 */
export function VoiceNote({ voice, mine }: { voice: Voice; mine: boolean }) {
  const { on, at, failed, toggle, seek } = usePlayer(voice)
  const started = on || at > 0

  return (
    <div className="flex items-center gap-3">
      <PlayButton
        on={on}
        failed={failed}
        onClick={toggle}
        className={mine ? 'bg-white text-cobalt' : 'bg-ink text-paper'}
      />
      <Waveform
        voice={voice}
        at={at}
        started={started}
        onSeek={seek}
        played={mine ? 'bg-white' : 'bg-ink'}
        rest={mine ? 'bg-white/45' : 'bg-ink/30'}
      />
      <span className="w-8 shrink-0 text-sm leading-[18px] font-medium tabular-nums">
        {clock(started ? at : voice.ms)}
      </span>
    </div>
  )
}
