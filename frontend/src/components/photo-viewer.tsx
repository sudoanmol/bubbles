import type { Image } from 'backend/protocol'
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon, XIcon } from 'lucide-react'
import { useEffect, useId, useRef } from 'react'

import { Avatar } from '@/components/avatar'
import { formatDay, formatTime } from '@/lib/time'
import { mediaSrc } from '@/lib/upload'

const round = 'flex size-10 shrink-0 items-center justify-center rounded-full bg-white/12 text-white hover:bg-white/20'

const sticker =
  'flex size-11 shrink-0 items-center justify-center rounded-full border-2 border-black bg-white text-black shadow-sticker-sun disabled:invisible'

/**
 * A message's photos full screen (Paper: "Images"), in a native modal `<dialog>`. Esc or a tap outside the photo closes
 * it; the arrows, arrow keys and a swipe page through them. Loaded the first time a photo is opened.
 */
export default function PhotoViewer({
  images,
  index,
  onIndex,
  sender,
  ts,
  onClose,
}: {
  images: Image[]
  index: number
  onIndex: (index: number) => void
  sender: { id: string; name: string; image?: string | null }
  ts: number
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const image = images[index]
  const go = (step: number) => onIndex(Math.min(Math.max(index + step, 0), images.length - 1))
  const swipe = useRef<{ x: number; moved: boolean }>({ x: 0, moved: false })

  useEffect(() => {
    const dialog = ref.current

    if (!dialog) return

    // The browser returns focus to whatever was focused before it opened. After a click a focused photo would keep its
    // bubble's message actions showing, so only a keyboard open (a visible focus ring) keeps its focus to return to.
    const active = document.activeElement

    if (active instanceof HTMLElement && !active.matches(':focus-visible')) active.blur()

    dialog.showModal()
    // Its own controls take Tab from here; focus on the dialog itself keeps the arrow keys working at once.
    dialog.focus()
  }, [])

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- keys bubble up from the focused control; a tap on the backdrop has no keyboard equivalent (Esc closes).
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      onClose={onClose}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') go(-1)

        if (e.key === 'ArrowRight') go(1)
      }}
      onTouchStart={(e) => (swipe.current = { x: e.touches[0].clientX, moved: false })}
      onTouchEnd={(e) => {
        const dx = e.changedTouches[0].clientX - swipe.current.x

        if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1)

        swipe.current.moved = Math.abs(dx) > 10
      }}
      // Clicks fall through the dialog's empty space to its backdrop (the dialog itself is the target), so a tap
      // around the photo closes it, unless it was the end of a swipe.
      onClick={(e) => e.target === e.currentTarget && !swipe.current.moved && ref.current?.close()}
      className="pointer-events-none fixed inset-0 m-0 h-auto max-h-none w-auto max-w-none flex-col border-0 bg-transparent p-0 text-white outline-none *:pointer-events-auto backdrop:pointer-events-auto backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-[#121212f0] open:flex [&:modal]:overscroll-contain"
    >
      <div className="flex items-center gap-3 px-5 py-4 *:pointer-events-auto">
        <Avatar id={sender.id} image={sender.image} className="size-9" />
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 id={`${id}-title`} className="truncate text-[15px] leading-[18px] font-semibold text-white">
            {sender.name}
          </h1>
          <span className="text-[13px] leading-4 text-white/65">
            {formatDay(ts)} {formatTime(ts)}
            {images.length > 1 && ` · ${index + 1} of ${images.length}`}
          </span>
        </div>
        <a href={mediaSrc(image.key)} download aria-label="Download" className={round}>
          <DownloadIcon className="size-[18px]" strokeWidth={2.5} />
        </a>
        <button type="button" aria-label="Close" className={round} onClick={() => ref.current?.close()}>
          <XIcon className="size-[18px]" strokeWidth={2.5} />
        </button>
      </div>
      <div className="pointer-events-none! flex min-h-0 flex-1 items-center justify-between gap-3 px-5 pb-7 *:pointer-events-auto">
        <button
          type="button"
          aria-label="Previous photo"
          disabled={index === 0}
          onClick={() => go(-1)}
          className={sticker}
        >
          <ChevronLeftIcon className="size-[18px]" strokeWidth={2.75} />
        </button>
        <img
          key={image.key}
          src={mediaSrc(image.key)}
          alt=""
          width={image.w}
          height={image.h}
          className="h-auto max-h-full max-w-full min-w-0 rounded-[14px] object-contain"
        />
        <button
          type="button"
          aria-label="Next photo"
          disabled={index === images.length - 1}
          onClick={() => go(1)}
          className={sticker}
        >
          <ChevronRightIcon className="size-[18px]" strokeWidth={2.75} />
        </button>
      </div>
    </dialog>
  )
}
