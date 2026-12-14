import { useQueryClient } from '@tanstack/react-query'
import { canEdit, MAX_BODY, MAX_IMAGES, previewText } from 'backend/protocol'
import { ArrowUpIcon, CircleAlertIcon, MicIcon, PencilIcon, PlusIcon, ReplyIcon, SmileIcon, XIcon } from 'lucide-react'
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState } from 'react'

import { ConnectionPill } from '@/components/connection-pill'
import { ProgressRing } from '@/components/progress-ring'
import { messagesQuery, outboxQuery } from '@/lib/api'
import { cn } from '@/lib/cn'
import { withPending, type LocalMessage } from '@/lib/log'
import { patchMessage, sendMessage, sendTyping, sendVoice } from '@/lib/socket'
import { mediaSrc, prepare, release, upload, UploadRefused, useProgress, type Upload } from '@/lib/upload'

// The picker (Base UI Popover + frimousse) loads on first hover or focus of its button, not with the chat.
const loadEmojiPicker = () => import('@/components/emoji-picker')
const EmojiPicker = lazy(loadEmojiPicker)

// The recorder loads the same way, from the mic button.
const loadRecorder = () => import('@/components/voice-recorder')
const VoiceRecorder = lazy(loadRecorder)

// Browsers that can't record (old Safari, some webviews) keep the send button.
const canRecord = typeof MediaRecorder !== 'undefined'

/** Replying to a message, or editing one of yours. */
export type ComposerMode = { t: 'reply' | 'edit'; message: LocalMessage } | null

export function Composer({
  chatId,
  uid,
  placeholder,
  names,
  mode,
  onMode,
}: {
  chatId: string
  uid: string
  placeholder: string
  names: Map<string, string>
  mode: ComposerMode
  onMode: (mode: ComposerMode) => void
}) {
  const queryClient = useQueryClient()
  // What you're writing; kept aside while you edit a message, and back when you're done.
  const [body, setBody] = useState('')
  // The text of the edit in progress, for the edit it belongs to. Choosing Edit (again) starts from the message.
  const [edit, setEdit] = useState<{ of: ComposerMode; text: string } | null>(null)
  const [emojiOpen, setEmojiOpen] = useState(false)
  const [emojiLoaded, setEmojiLoaded] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const emojiButton = useRef<HTMLButtonElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const [photos, setPhotos] = useState<Upload[]>([])
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [micError, setMicError] = useState<string | null>(null)
  const editing = mode?.t === 'edit'
  const text = mode?.t === 'edit' ? (edit?.of === mode ? edit.text : mode.message.body) : body
  const setText = (value: string) => (editing ? setEdit({ of: mode, text: value }) : setBody(value))

  /**
   * Adds photos (from +, paste or drop), up to MAX_IMAGES. Each starts uploading as it lands in the tray, so Send
   * doesn't wait; one that fails for any reason but a refusal is tried again when the message is sent.
   * ponytail: a photo removed after it uploaded stays in R2; sweep unreferenced keys if storage costs matter.
   */
  const addPhotos = (files: File[]) => {
    setPhotoError(null)

    for (const file of files.filter((f) => f.type.startsWith('image/')).slice(0, MAX_IMAGES - photos.length))
      prepare(file, uid)
        .then((photo) => {
          setPhotos((held) => (held.length < MAX_IMAGES ? [...held, photo] : held))
          upload(photo).catch((error) => {
            if (!(error instanceof UploadRefused)) return
            setPhotoError(error.message)
            setPhotos((held) => held.filter((p) => p.key !== photo.key))
          })
        })
        .catch((error) => setPhotoError(error instanceof Error ? error.message : 'Could not add that photo'))
  }

  // Photos dropped anywhere on the chat land here, except while editing, which has no tray.
  const onDrop = useEffectEvent((files: File[]) => {
    if (!editing) addPhotos(files)
  })

  useEffect(() => {
    const over = (e: DragEvent) => e.dataTransfer?.types.includes('Files') && e.preventDefault()

    const drop = (e: DragEvent) => {
      if (!e.dataTransfer?.files.length) return
      e.preventDefault()
      onDrop([...e.dataTransfer.files])
    }

    window.addEventListener('dragover', over)
    window.addEventListener('drop', drop)

    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('drop', drop)
    }
  }, [])

  // Ready to type when a chat opens. Not on touch screens, where focusing would pop the keyboard over the chat.
  useEffect(() => {
    if (matchMedia('(pointer: fine)').matches) input.current?.focus()
  }, [])

  useEffect(() => {
    if (mode) input.current?.focus()
  }, [mode])

  const send = () => {
    const trimmed = text.trim()

    if (mode?.t === 'edit') {
      if (trimmed && trimmed !== mode.message.body)
        patchMessage(queryClient, uid, mode.message, { t: 'edit', body: trimmed })
      onMode(null)

      return
    }

    if (!trimmed && !photos.length) return
    sendMessage(queryClient, chatId, uid, trimmed, mode?.message, photos)
    setBody('')
    setPhotos([])
    setPhotoError(null)
    onMode(null)
  }

  const ready = !!text.trim() || (!editing && photos.length > 0)
  // With nothing to send, the mic takes the send button's place (Paper: "Voice recording").
  const mic = canRecord && !editing && !ready

  /** Puts the emoji where the caret was, then hands focus back to the input. */
  const insert = (emoji: string) => {
    const start = input.current?.selectionStart ?? text.length
    const end = input.current?.selectionEnd ?? text.length
    setText(text.slice(0, start) + emoji + text.slice(end))
    setEmojiOpen(false)
    requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.setSelectionRange(start + emoji.length, start + emoji.length)
    })
  }

  return (
    <form
      className="relative shrink-0 px-4 pb-4 md:px-7 md:pb-6"
      onSubmit={(e) => {
        e.preventDefault()
        send()
      }}
    >
      <ConnectionPill />
      {mode && (
        <div
          className={cn(
            'mb-2 ml-[60px] flex items-center gap-3 rounded-[18px] border-2 py-2 pr-2 pl-3.5 shadow-[2px_2px_0_var(--color-ink)]',
            mode.t === 'edit' ? 'border-black bg-sun text-black' : 'border-ink bg-paper'
          )}
        >
          {mode.t === 'edit' ? (
            <PencilIcon className="size-[17px] shrink-0" strokeWidth={2.5} aria-hidden="true" />
          ) : (
            <ReplyIcon className="size-[18px] shrink-0 text-cobalt-text" strokeWidth={2.5} aria-hidden="true" />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-px">
            <span className="text-[13px] leading-4 font-bold">
              {mode.t === 'edit'
                ? 'Editing message'
                : mode.message.sender === uid
                  ? 'Replying to yourself'
                  : `Replying to ${names.get(mode.message.sender) ?? 'them'}`}
            </span>
            <span
              className={cn(
                'truncate text-sm leading-[18px]',
                mode.t === 'edit' ? 'text-black/70' : 'text-muted-foreground'
              )}
            >
              {previewText(mode.message)}
            </span>
          </div>
          <button
            type="button"
            aria-label={mode.t === 'edit' ? 'Cancel editing' : 'Cancel reply'}
            onClick={() => onMode(null)}
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-full',
              mode.t === 'edit' ? 'bg-white' : 'bg-wash'
            )}
          >
            <XIcon className="size-4" strokeWidth={2.5} />
          </button>
        </div>
      )}
      {/* Paper: "Images", the tray of picked photos above the field. */}
      {!editing && (photos.length > 0 || photoError) && (
        <div className="mb-2 ml-[60px] flex w-fit max-w-[calc(100%-60px)] flex-wrap items-center gap-2.5 rounded-[18px] border-2 border-ink bg-paper p-2.5 shadow-[2px_2px_0_var(--color-ink)]">
          {photos.map((photo) => (
            <Thumb
              key={photo.key}
              photo={photo}
              onRemove={() => {
                setPhotos((held) => held.filter((p) => p !== photo))
                release(photo.key)
              }}
            />
          ))}
          {photos.length > 0 && photos.length < MAX_IMAGES && (
            <button
              type="button"
              aria-label="Add more photos"
              onClick={() => filePicker.current?.click()}
              className="flex size-[72px] shrink-0 items-center justify-center rounded-[14px] border-2 border-dashed border-dash text-muted-foreground transition-colors hover:border-ink hover:text-ink"
            >
              <PlusIcon className="size-5" strokeWidth={2.75} />
            </button>
          )}
          {photoError && <span className="px-1 text-sm font-semibold text-danger">{photoError}</span>}
        </div>
      )}
      <input
        ref={filePicker}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          addPhotos([...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
      {recording ? (
        <Suspense>
          <VoiceRecorder
            uid={uid}
            onSend={(voice) => {
              // Someone who chose Edit while recording keeps it: the field comes back with that message in it.
              sendVoice(queryClient, chatId, uid, voice, mode?.t === 'reply' ? mode.message : undefined)
              setRecording(false)

              if (!editing) onMode(null)
            }}
            onCancel={() => setRecording(false)}
            onError={(message) => {
              setMicError(message)
              setRecording(false)
            }}
          />
        </Suspense>
      ) : (
        <div className="flex items-end gap-3">
          <button
            type="button"
            aria-label="Add photos"
            disabled={editing || photos.length >= MAX_IMAGES}
            onClick={() => filePicker.current?.click()}
            className="relative -top-1 flex size-12 shrink-0 items-center justify-center rounded-full border-2 border-ink bg-paper text-ink shadow-[2px_2px_0_var(--color-ink)] transition-colors hover:border-black hover:bg-sun hover:text-black disabled:border-dashed disabled:border-dash disabled:text-faded disabled:shadow-none disabled:hover:bg-paper"
          >
            <PlusIcon className="size-5" strokeWidth={2.75} />
          </button>
          <div className="relative flex min-h-14 min-w-0 flex-1 items-end gap-1 rounded-[28px] border-2 border-ink bg-paper py-1.5 pr-1.5 pl-5 shadow-sticker">
            {/* Why the mic can't record, in place of the placeholder until you type. */}
            {micError && !text && (
              <span className="pointer-events-none absolute inset-y-0 left-5 flex items-center gap-2 pr-28 text-[15px] leading-[22px] font-medium text-danger">
                <CircleAlertIcon className="size-4 shrink-0 fill-danger text-paper" strokeWidth={2.5} />
                <span className="truncate">{micError}</span>
              </span>
            )}
            <textarea
              ref={input}
              aria-label={placeholder}
              placeholder={micError ? '' : photos.length && !editing ? 'Add a caption' : placeholder}
              rows={1}
              maxLength={MAX_BODY}
              value={text}
              onPaste={(e) => {
                const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))

                if (!files.length || editing) return
                e.preventDefault()
                addPhotos(files)
              }}
              onChange={(e) => {
                setText(e.target.value)
                setMicError(null)

                if (e.target.value.trim() && !editing) sendTyping(chatId)
              }}
              onKeyDown={(e) => {
                // Not while an IME is composing: that Enter picks the characters. Safari says so only by keyCode 229.
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                  e.preventDefault()
                  send()
                }

                if (e.key === 'Escape' && mode) onMode(null)

                // Up in an empty field edits your last message, as in Slack and Discord.
                if (e.key === 'ArrowUp' && !text && !mode) {
                  const last = withPending(
                    chatId,
                    queryClient.getQueryData(messagesQuery(chatId).queryKey) ?? [],
                    queryClient.getQueryData(outboxQuery.queryKey) ?? [],
                    uid
                  ).findLast((m) => m.kind === 'text' && m.sender === uid && m.seq !== null && !m.deleted)

                  if (last && canEdit(last, uid, Date.now())) {
                    e.preventDefault()
                    onMode({ t: 'edit', message: last })
                  }
                }
              }}
              className="[field-sizing:content] max-h-40 min-h-11 min-w-0 flex-1 resize-none bg-transparent py-[11px] text-base leading-[22px] outline-none placeholder:text-muted-foreground"
            />
            <button
              ref={emojiButton}
              type="button"
              aria-label="Emoji"
              aria-expanded={emojiOpen}
              className={cn(
                'mb-0.5 flex size-10 shrink-0 items-center justify-center rounded-full transition-colors hover:text-ink aria-expanded:bg-wash aria-expanded:text-ink',
                text ? 'text-ink' : 'text-muted-foreground'
              )}
              onPointerEnter={() => void loadEmojiPicker()}
              onFocus={() => void loadEmojiPicker()}
              onClick={() => {
                setEmojiLoaded(true)
                setEmojiOpen(!emojiOpen)
              }}
            >
              <SmileIcon className="size-[22px]" strokeWidth={2} />
            </button>
            {emojiLoaded && (
              <Suspense>
                <EmojiPicker open={emojiOpen} onOpenChange={setEmojiOpen} anchor={emojiButton} onPick={insert} />
              </Suspense>
            )}
            {mic ? (
              <button
                type="button"
                aria-label="Record a voice message"
                onPointerEnter={() => void loadRecorder()}
                onFocus={() => void loadRecorder()}
                onClick={() => {
                  setMicError(null)
                  setRecording(true)
                }}
                className="mb-0.5 flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-ink bg-paper text-ink transition-colors hover:border-black hover:bg-sun hover:text-black"
              >
                <MicIcon className="size-[18px]" strokeWidth={2.5} />
              </button>
            ) : (
              /* Lights up (sun) only when there is something to send. */
              <button
                type="submit"
                aria-label="Send"
                disabled={!ready}
                className="mb-0.5 flex size-10 shrink-0 items-center justify-center rounded-full border-2 border-black bg-sun text-black transition-colors disabled:cursor-default disabled:border-transparent disabled:bg-wash disabled:text-faded"
              >
                <ArrowUpIcon className="size-[18px]" strokeWidth={2.75} />
              </button>
            )}
          </div>
        </div>
      )}
    </form>
  )
}

/** A picked photo in the tray: dimmed under its upload's progress until it's up. */
function Thumb({ photo, onRemove }: { photo: Upload; onRemove: () => void }) {
  const progress = useProgress([photo.key])

  return (
    <div className="relative size-[72px] shrink-0">
      <img src={mediaSrc(photo.key)} alt="" className="size-full rounded-[14px] object-cover" />
      {progress !== 1 && (
        <span className="absolute inset-0 flex items-center justify-center rounded-[14px] bg-black/35">
          <ProgressRing value={progress} className="size-[30px]" />
        </span>
      )}
      <button
        type="button"
        aria-label="Remove photo"
        onClick={onRemove}
        className="absolute -top-1.5 -right-1.5 flex size-[22px] items-center justify-center rounded-full border-2 border-paper bg-ink text-paper"
      >
        <XIcon className="size-2.5" strokeWidth={4} />
      </button>
    </div>
  )
}
