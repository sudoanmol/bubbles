import { MAX_VOICE_MS, peaksOf } from 'backend/protocol'
import { ArrowUpIcon, SquareIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { ulid } from 'ulid'

import { clock, PlayButton, usePlayer, Waveform } from '@/components/voice-note'
import { keep, release as forget, type Recording } from '@/lib/upload'

// AAC in MP4 (Chrome, Safari) plays in every browser. Firefox records only Opus, which Safari 18.4+ plays too.
// ponytail: a Firefox recording won't play on older Safari; transcode on the server if that comes up.
const TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus']

/** How often the level is sampled: one waveform bar each. */
const TICK_MS = 100

/** Bars kept on screen; older ones have scrolled out of the field. */
const SHOWN = 300

/**
 * Records from the mic as soon as it's shown (Paper: "Voice recording"): the field becomes a timer and a live
 * waveform, the + button a bin. Stop to listen back before sending. Esc or the bin throws it away; Enter or send
 * sends it. Recording stops at MAX_VOICE_MS, or if the mic goes away, and goes to listening back. Loaded on first
 * hover or focus of the mic, not with the chat.
 */
export default function VoiceRecorder({
  uid,
  onSend,
  onCancel,
  onError,
}: {
  uid: string
  onSend: (recording: Recording) => void
  onCancel: () => void
  onError: (message: string) => void
}) {
  const [levels, setLevels] = useState<number[]>([])
  const [ms, setMs] = useState(0)
  const [clip, setClip] = useState<Recording | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const recorder = useRef<MediaRecorder>(null)
  const all = useRef<number[]>([])
  // What happens to the finished clip. Listening back, unless send asks for it: a lost mic stops the recorder too.
  const then = useRef<(recording: Recording) => void>(setClip)
  // Lets go of the mic, the level meter and the clock.
  const release = useRef(() => {})

  const fail = useEffectEvent(onError)

  useEffect(() => {
    let stream: MediaStream | undefined
    let audio: AudioContext | undefined
    let tick: ReturnType<typeof setInterval> | undefined
    let gone = false

    release.current = () => {
      clearInterval(tick)
      stream?.getTracks().forEach((t) => t.stop())
      void audio?.close()
    }

    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((s) => {
        stream = s

        if (gone) return s.getTracks().forEach((t) => t.stop())
        const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported(t))
        const rec = new MediaRecorder(s, mimeType ? { mimeType } : undefined)
        const chunks: Blob[] = []
        let length = 0
        rec.ondataavailable = (e) => chunks.push(e.data)

        rec.onstop = () => {
          release.current()

          if (!length) return fail("Couldn't start the microphone")

          const recording = {
            key: `${uid}/${ulid()}`,
            ms: Math.round(length),
            peaks: peaksOf(all.current),
            blob: new Blob(chunks, { type: rec.mimeType }),
          }

          keep(recording)
          then.current(recording)
        }

        rec.start()
        recorder.current = rec

        // The level is the loudness (RMS) of the last stretch of samples, square-rooted so quiet speech still shows.
        audio = new AudioContext()
        const analyser = audio.createAnalyser()
        audio.createMediaStreamSource(s).connect(analyser)
        const samples = new Float32Array(analyser.fftSize)
        const start = performance.now()

        tick = setInterval(() => {
          const elapsed = performance.now() - start

          // Stops like the stop button: the mic goes, and the clip waits in listen-back. The server refuses anything longer.
          if (elapsed >= MAX_VOICE_MS) {
            length = MAX_VOICE_MS
            setMs(MAX_VOICE_MS)

            return rec.state === 'recording' && rec.stop()
          }

          analyser.getFloatTimeDomainData(samples)
          const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length)
          all.current.push(Math.min(1, Math.sqrt(rms) * 2))
          setLevels(all.current.slice(-SHOWN))
          length = elapsed
          setMs(elapsed)
        }, TICK_MS)
      })
      .catch((error) =>
        fail(
          error instanceof DOMException && error.name === 'NotAllowedError'
            ? "Microphone is blocked. Allow it in your browser's site settings."
            : "Couldn't start the microphone"
        )
      )

    return () => {
      gone = true

      // Thrown away: no clip to hand over.
      if (recorder.current) recorder.current.onstop = null

      if (recorder.current?.state !== 'inactive') recorder.current?.stop()
      release.current()
    }
  }, [uid])

  /** Stops recording and hands over the finished clip, once the recorder has written it out. */
  const finish = (next: (recording: Recording) => void) => {
    const rec = recorder.current

    if (!rec || rec.state === 'inactive' || ms < TICK_MS) return
    then.current = next
    rec.stop()
  }

  const send = () => (clip ? onSend(clip) : finish(onSend))

  // Thrown away: a clip being listened back to lets go of its file.
  const discard = () => {
    if (clip) forget(clip.key)
    onCancel()
  }

  const keys = useEffectEvent((e: KeyboardEvent) => {
    // Only with focus here or nowhere: these keys mean something else in the search box or a dialog.
    if (e.target instanceof Node && e.target !== document.body && !root.current?.contains(e.target)) return

    if (e.key === 'Escape') return discard()

    // Enter on a focused button presses it.
    if (e.target instanceof Element && e.target.closest('button')) return

    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault()
      send()
    }
  })

  useEffect(() => {
    window.addEventListener('keydown', keys)

    return () => window.removeEventListener('keydown', keys)
  }, [])

  return (
    <div ref={root} className="flex items-end gap-3">
      <button
        type="button"
        aria-label="Discard voice message"
        onClick={discard}
        className="relative -top-1 flex size-12 shrink-0 items-center justify-center rounded-full border-2 border-ink bg-paper text-danger shadow-[2px_2px_0_var(--color-ink)]"
      >
        <Trash2Icon className="size-5" strokeWidth={2.25} />
      </button>
      {clip ? (
        <Review clip={clip} onSend={send} />
      ) : (
        <div className="flex min-h-14 min-w-0 flex-1 items-center gap-1 rounded-[28px] border-2 border-ink bg-paper py-1.5 pr-1.5 pl-5 shadow-sticker">
          <span className="flex w-[68px] shrink-0 items-center gap-2" role="timer" aria-label="Recording">
            <span className="size-2.5 shrink-0 animate-pulse rounded-full bg-danger" />
            <span className="font-medium tabular-nums">{clock(ms)}</span>
          </span>
          {/* Bars fill toward send over a dotted track; once they reach it, the oldest scroll out on the left. */}
          <div className="flex h-10 min-w-0 flex-1 justify-end overflow-hidden pr-2" aria-hidden="true">
            <div className="flex min-w-full shrink-0 items-center gap-[3px]">
              {levels.map((level, i) => (
                <span key={i} style={{ height: 4 + level * 24 }} className="w-[3px] shrink-0 rounded-full bg-ink" />
              ))}
              <span className="h-0 min-w-0 flex-1 border-t-[3px] border-dotted border-dash" />
            </div>
          </div>
          <button
            type="button"
            aria-label="Stop and listen back"
            onClick={() => finish(setClip)}
            className="flex size-10 shrink-0 items-center justify-center rounded-full bg-wash text-ink"
          >
            <SquareIcon className="size-3.5 fill-current" strokeWidth={0} />
          </button>
          <SendButton onClick={send} />
        </div>
      )}
    </div>
  )
}

/** The finished clip, to play through before sending: tap or drag along the waveform to jump. */
function Review({ clip, onSend }: { clip: Recording; onSend: () => void }) {
  const { on, at, failed, toggle, seek } = usePlayer(clip)

  return (
    <div className="flex min-h-14 min-w-0 flex-1 items-center gap-1 rounded-[28px] border-2 border-ink bg-paper p-1.5 shadow-sticker">
      <PlayButton on={on} failed={failed} onClick={toggle} className="bg-ink text-paper" />
      <Waveform
        voice={clip}
        at={at}
        started={on || at > 0}
        onSeek={seek}
        played="bg-ink"
        rest="bg-ink/30"
        className="mx-3 min-w-0 flex-1"
      />
      <span className="shrink-0 pr-2 font-medium tabular-nums">
        {clock(at)}
        {/* A phone keeps the width for the waveform. */}
        <span className="max-md:hidden"> / {clock(clip.ms)}</span>
      </span>
      <SendButton onClick={onSend} />
    </div>
  )
}

function SendButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label="Send voice message"
      onClick={onClick}
      className="flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-black bg-sun text-black"
    >
      <ArrowUpIcon className="size-[18px]" strokeWidth={2.75} />
    </button>
  )
}
