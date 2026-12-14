import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { canEdit, groupEvent, PAGE, type Member, type Read, type Message as Stored } from 'backend/protocol'
import { BanIcon, ClockIcon, RotateCcwIcon } from 'lucide-react'
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'

import { Avatar } from '@/components/avatar'
import { ChatHeader } from '@/components/chat-header'
import { Composer, type ComposerMode } from '@/components/composer'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ErrorState } from '@/components/error-state'
import { LinkCard, Linkified } from '@/components/link-card'
import { MessageActions, Reactions } from '@/components/message-actions'
import { Photos } from '@/components/photos'
import { ReadBy } from '@/components/read-by'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Message, MessageContent, MessageFooter, MessageGroup } from '@/components/ui/message'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/ui/message-scroller'
import { VoiceNote } from '@/components/voice-note'
import { useNow } from '@/hooks/use-now'
import { api, chatQuery, hydrateChat, messagesQuery, outboxQuery, upsertMessages } from '@/lib/api'
import { cn } from '@/lib/cn'
import { describe, firstName } from '@/lib/group-events'
import { newestSent, withPending, type LocalMessage } from '@/lib/log'
import { discardMessage, markRead, patchMessage, retryMessage, useConnection } from '@/lib/socket'
import { cachedOlder, checkAccount, currentUid, saveMessages } from '@/lib/store'
import { day, formatDay, formatShort, formatTime } from '@/lib/time'
import { useTyping } from '@/lib/typing'

// Only someone out of a group sees this bar, so it loads on demand.
const LeftGroupBar = lazy(() => import('@/components/left-group-bar'))

// Loads the first time a photo is opened.
const PhotoViewer = lazy(() => import('@/components/photo-viewer'))

export const Route = createFileRoute('/_app/c/$chatId')({
  // The local copy renders first; the network only blocks a chat this device has never opened.
  loader: async ({ context: { queryClient }, params: { chatId } }) => {
    await hydrateChat(queryClient, chatId)

    // Never opened here: its messages load alongside the chat rather than after it. Opened before, they sync once
    // the list is on screen.
    if (!queryClient.getQueryData(messagesQuery(chatId).queryKey)) void queryClient.prefetchQuery(messagesQuery(chatId))
    await queryClient.query({ ...chatQuery(chatId), staleTime: 'static' })
  },
  component: ChatView,
  errorComponent: ErrorState,
})

function ChatView() {
  const { chatId } = Route.useParams()

  // Keyed so scroll position, load state, the draft and a reply or edit in progress reset when switching chats.
  return <Chat key={chatId} chatId={chatId} />
}

function Chat({ chatId }: { chatId: string }) {
  const { user } = Route.useRouteContext()
  const { data: chat } = useSuspenseQuery(chatQuery(chatId))
  const [mode, setMode] = useState<ComposerMode>(null)
  const names = new Map(chat.members.map((m) => [m.id, m.id === user.id ? 'You' : firstName(m.name)]))
  const title = chat.group?.name ?? chat.members.find((m) => m.id !== user.id)?.name ?? user.name
  // Out of a group (left, removed, or it was deleted): the history stays, the composer goes.
  const inChat = !chat.group || chat.members.some((m) => m.id === user.id && m.left === null)

  return (
    <>
      <ChatHeader chat={chat} uid={user.id} />
      {/* autoScroll keeps the view pinned to the newest message while you are at the bottom, through layout
          shifts (fonts, older pages, new messages); scrolling up releases it. */}
      <MessageScrollerProvider defaultScrollPosition="end" autoScroll>
        <MessageList
          chatId={chatId}
          uid={user.id}
          names={names}
          members={chat.members}
          group={chat.group !== null}
          reads={chat.reads}
          readOnly={!inChat}
          onMode={setMode}
        />
      </MessageScrollerProvider>
      {inChat ? (
        <Composer
          chatId={chatId}
          uid={user.id}
          placeholder={`Message ${chat.group ? title : firstName(title)}`}
          names={names}
          mode={mode}
          onMode={setMode}
        />
      ) : (
        <Suspense>
          <LeftGroupBar chat={chat} uid={user.id} />
        </Suspense>
      )}
    </>
  )
}

function MessageList({
  chatId,
  uid,
  names,
  members,
  group,
  reads,
  readOnly,
  onMode,
}: {
  chatId: string
  uid: string
  names: Map<string, string>
  members: Member[]
  group: boolean
  reads: Record<string, Read>
  /** Out of the group: the history stays, but you can't act on it. */
  readOnly: boolean
  onMode: (mode: ComposerMode) => void
}) {
  const queryClient = useQueryClient()
  const { data: log } = useSuspenseQuery(messagesQuery(chatId))
  const { data: outbox } = useSuspenseQuery(outboxQuery)
  const messages = withPending(chatId, log, outbox, uid)
  const lastMine = messages.findLast((m) => m.kind === 'text' && m.sender === uid && !m.deleted)
  const [deleting, setDeleting] = useState<LocalMessage | null>(null)
  const [viewing, setViewing] = useState<{ message: LocalMessage; index: number } | null>(null)
  const { scrollToEnd } = useMessageScroller()

  // Sending a message always brings you to the end, wherever you were, as in every messenger.
  const newest = messages.at(-1)
  const justSent = newest?.sender === uid && newest.seq === null ? newest.cid : null
  useEffect(() => {
    if (justSent) scrollToEnd()
  }, [justSent, scrollToEnd])

  // The clock the edit window is checked against; Edit disappears within half a minute of the window closing. It
  // stops once none of yours can still be edited, and starts again with your next message.
  const now = useNow((at) => (messages.some((m) => m.kind === 'text' && canEdit(m, uid, at)) ? 30_000 : null))

  // How far each of the others has read: their receipt, or their own newest message, whichever is later.
  const others = members.filter((m) => m.id !== uid)

  const sentBy = newestSent(
    messages,
    others.map((m) => m.id)
  )

  const readOf = new Map<string, Read>(
    others.map((m) => {
      const theirs = sentBy.get(m.id)
      const read = reads[m.id] ?? { seq: 0, ts: 0 }

      return [m.id, theirs?.seq && theirs.seq > read.seq ? { seq: theirs.seq, ts: theirs.ts } : read]
    })
  )

  // The message each reply quotes, looked up once rather than searched for per reply.
  const bySeq = new Map(messages.map((m) => [m.seq, m]))

  /** Under your newest message: who has read it. A DM says when; a group names them (Paper: "Groups: …"). */
  const receipt = (m: LocalMessage): ReactNode => {
    if (m.seq === null) return null
    // Whoever was in the chat when it was sent, even if they've left since.
    const present = others.filter((o) => o.left === null || o.left > m.seq!)
    const readers = present.filter((o) => (readOf.get(o.id)?.seq ?? 0) >= m.seq!)

    if (!readers.length) return null

    if (!group) return `Read ${formatShort(readOf.get(readers[0].id)!.ts)}`

    return (
      <ReadBy
        readers={readers.map((r) => ({ ...r, ts: readOf.get(r.id)!.ts }))}
        waiting={present.filter((o) => !readers.includes(o))}
      />
    )
  }

  const byId = new Map(members.map((m) => [m.id, m]))

  return (
    <MessageScroller className="flex-1">
      <MessageScrollerViewport preserveScrollOnPrepend aria-label="Messages">
        <MessageScrollerContent className="justify-end gap-1.5 p-4 md:p-7">
          <LoadOlder chatId={chatId} messages={log} />
          {messages.length === 0 && (
            <p className="m-auto text-center text-sm text-muted-foreground">No messages yet. Say hi!</p>
          )}
          {runs(messages).map((run, r, all) => {
            const first = run[0]
            const mine = first.sender === uid
            const prev = all[r - 1]?.at(-1)
            const apart = !prev || apartInTime(prev, first)
            const sender = byId.get(first.sender)
            const labelled = group && !mine && first.kind === 'text'

            return (
              <Fragment key={first.cid}>
                {/* Paper: "Time separators". */}
                {apart && (
                  <MessageScrollerItem className="mt-4 mb-2.5 self-center text-xs text-muted-foreground first:mt-0">
                    <span className="font-semibold tracking-[0.08em] uppercase">{formatDay(first.ts)}</span>
                    <span className="font-medium"> {formatTime(first.ts)}</span>
                  </MessageScrollerItem>
                )}
                {first.kind === 'system' ? (
                  // Paper: "Group chat". A run of group events: one centered line each.
                  <MessageScrollerItem className={cn('flex flex-col items-center gap-1 py-1', !apart && 'mt-2')}>
                    {run.map((m) => (
                      <p key={m.cid} className="text-center text-[13px] leading-[18px] text-muted-foreground">
                        {describe(groupEvent(m.body), uid, (name) => (
                          <span className="font-semibold text-ink">{name}</span>
                        )).map((part, i) => (
                          <Fragment key={i}>{part}</Fragment>
                        ))}
                      </p>
                    ))}
                  </MessageScrollerItem>
                ) : (
                  <MessageGroup className={cn(!apart && 'mt-2')}>
                    {/* In a group, their name heads each run of their messages. */}
                    {labelled && (
                      <span className="-mb-0.5 pl-[50px] text-[13px] leading-4 font-semibold text-muted-foreground">
                        {sender?.name ? firstName(sender.name) : 'Someone'}
                      </span>
                    )}
                    {run.map((m, i) => (
                      <MessageRow
                        key={m.cid}
                        message={m}
                        uid={uid}
                        mine={mine}
                        first={i === 0}
                        last={i === run.length - 1}
                        labelled={labelled}
                        sender={sender}
                        quoted={m.reply ? bySeq.get(m.reply.seq) : undefined}
                        names={names}
                        editable={canEdit(m, uid, now)}
                        readOnly={readOnly}
                        showStatus={m === lastMine || !!m.failed}
                        receipt={m === lastMine || m.failed ? receipt(m) : null}
                        onMode={onMode}
                        onDelete={() => setDeleting(m)}
                        onView={(index) => setViewing({ message: m, index })}
                      />
                    ))}
                  </MessageGroup>
                )}
              </Fragment>
            )
          })}
          <TypingIndicator chatId={chatId} uid={uid} group={group} names={names} byId={byId} />
        </MessageScrollerContent>
      </MessageScrollerViewport>
      <MessageScrollerButton />
      <MarkRead chatId={chatId} end={log.at(-1)?.seq} />
      {viewing && (
        <Suspense>
          <PhotoViewer
            images={viewing.message.images}
            index={viewing.index}
            onIndex={(index) => setViewing({ ...viewing, index })}
            sender={{
              id: viewing.message.sender,
              name: byId.get(viewing.message.sender)?.name ?? 'Someone',
              image: byId.get(viewing.message.sender)?.image,
            }}
            ts={viewing.message.ts}
            onClose={() => setViewing(null)}
          />
        </Suspense>
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title="Delete this message?"
        description="It's removed for everyone in the chat. They'll see that you deleted a message."
        action="Delete for everyone"
        onConfirm={() => {
          if (deleting) patchMessage(queryClient, uid, deleting, { t: 'delete' })
        }}
      />
    </MessageScroller>
  )
}

/**
 * Who is typing here (Paper: "Typing & presence"). Its own component, so typing anywhere re-renders only this, and
 * only for this chat.
 */
function TypingIndicator({
  chatId,
  uid,
  group,
  names,
  byId,
}: {
  chatId: string
  uid: string
  group: boolean
  names: Map<string, string>
  byId: Map<string, Member>
}) {
  const typing = useTyping(chatId).filter((id) => id !== uid)

  if (!typing.length) return null

  return (
    <MessageScrollerItem className="mt-2 flex items-end gap-2 self-start">
      {group && <Avatar id={typing[0]} image={byId.get(typing[0])?.image} className="size-7" />}
      <output
        aria-label={`${typing.map((id) => names.get(id) ?? 'Someone').join(', ')} typing`}
        className="flex gap-[5px] rounded-bubble rounded-bl-[6px] border-[1.5px] border-line bg-paper px-4 py-3.5"
      >
        {['bg-gum', 'bg-sun [animation-delay:150ms]', 'bg-cobalt [animation-delay:300ms]'].map((dot) => (
          <span key={dot} className={cn('size-2 rounded-full motion-safe:animate-typing', dot)} />
        ))}
      </output>
    </MessageScrollerItem>
  )
}

/**
 * An open chat in a visible tab is read up to its newest entry; sent again on reconnect (the socket forgets it). Its
 * own component, so the tab's visibility and the connection don't re-render the list.
 */
function MarkRead({ chatId, end }: { chatId: string; end: number | undefined }) {
  const queryClient = useQueryClient()
  const visible = useSyncExternalStore(onVisibility, () => document.visibilityState === 'visible')
  const connection = useConnection()
  useEffect(() => {
    if (visible && end) markRead(queryClient, chatId, end)
  }, [queryClient, chatId, end, visible, connection])

  return null
}

/** One message: its bubble (or the line left by a delete), its reactions, and what's under it. */
function MessageRow({
  message: m,
  uid,
  mine,
  first,
  last,
  labelled,
  sender,
  quoted,
  names,
  editable,
  readOnly,
  showStatus,
  receipt,
  onMode,
  onDelete,
  onView,
}: {
  message: LocalMessage
  uid: string
  mine: boolean
  /** Where it falls in its run of messages from one sender, which sets its corners. */
  first: boolean
  last: boolean
  /** In a group, others' messages have their avatar beside the run's last bubble. */
  labelled: boolean
  sender: Member | undefined
  quoted: LocalMessage | undefined
  names: Map<string, string>
  editable: boolean
  readOnly: boolean
  showStatus: boolean
  receipt: ReactNode
  onMode: (mode: ComposerMode) => void
  onDelete: () => void
  onView: (index: number) => void
}) {
  const queryClient = useQueryClient()
  const { scrollToMessage } = useMessageScroller()
  const react = (emoji: string | null) => patchMessage(queryClient, uid, m, { t: 'react', emoji })

  return (
    <MessageScrollerItem messageId={m.cid}>
      <Message align={mine ? 'end' : 'start'}>
        {/* ...and their small avatar sits beside its last bubble. */}
        {labelled &&
          (last ? (
            <Avatar id={m.sender} image={sender?.image} className="size-7 self-end" />
          ) : (
            <span className="w-7 shrink-0" />
          ))}
        <MessageContent>
          {m.deleted ? (
            <div
              className={cn(
                'flex w-fit items-center gap-2 rounded-bubble border-[1.5px] border-dashed border-dash px-4 py-[11px] text-[15px] leading-[22px] text-muted-foreground italic group-data-[align=end]/message:self-end',
                corners(mine, first, last)
              )}
            >
              <BanIcon className="size-[15px] shrink-0" strokeWidth={2.25} aria-hidden="true" />
              {mine ? 'You deleted this message' : `${names.get(m.sender) ?? 'They'} deleted this message`}
            </div>
          ) : (
            <Bubble variant={mine ? 'outgoing' : 'incoming'}>
              {/* Photos with nothing else need no bubble around them (Paper: "Images"). */}
              {m.images.length > 0 && !m.body && !m.reply ? (
                <Photos
                  images={m.images}
                  sending={m.seq === null && !m.failed}
                  failed={m.failed}
                  onOpen={(index) => onView(index)}
                  className={cn(
                    'w-[300px] rounded-bubble group-data-[align=end]/bubble:self-end',
                    corners(mine, first, last)
                  )}
                />
              ) : (
                <BubbleContent
                  className={cn(
                    corners(mine, first, last),
                    // The photos set the width; a caption wraps under them.
                    m.images.length > 0
                      ? 'flex w-[311px] flex-col gap-1 p-1'
                      : m.link
                        ? 'flex w-[360px] flex-col gap-2.5 p-2 pb-3'
                        : m.reply
                          ? 'flex w-fit flex-col gap-2.5 p-2 pb-3'
                          : m.voice
                            ? 'w-fit py-2 pr-4 pl-2'
                            : 'w-fit px-4 py-3'
                  )}
                >
                  {m.reply && (
                    <button
                      type="button"
                      onClick={() => quoted && scrollToMessage(quoted.cid, { behavior: 'smooth' })}
                      className={cn(
                        'flex w-full min-w-0 flex-col gap-0.5 rounded-[6px_14px_14px_6px] border-l-[3px] py-1.5 pr-3 pl-2.5 text-left',
                        mine ? 'border-white bg-black/18' : 'border-cobalt-text bg-wash'
                      )}
                    >
                      <span className={cn('text-[13px] leading-4 font-bold', mine ? 'text-white' : 'text-cobalt-text')}>
                        {names.get(m.reply.sender) ?? 'Someone'}
                      </span>
                      <span
                        className={cn(
                          'line-clamp-2 text-sm leading-[18px]',
                          mine ? 'text-white/80' : 'text-muted-foreground'
                        )}
                      >
                        {m.reply.body}
                      </span>
                    </button>
                  )}
                  {m.voice && <VoiceNote voice={m.voice} mine={mine} />}
                  {m.images.length > 0 && (
                    <Photos
                      images={m.images}
                      sending={m.seq === null && !m.failed}
                      failed={m.failed}
                      onOpen={(index) => onView(index)}
                      className="w-full rounded-[18px] rounded-b-[6px]"
                    />
                  )}
                  {m.link && <LinkCard link={m.link} mine={mine} />}
                  {m.body && (
                    <div className={cn(m.images.length ? 'px-3 py-2' : (m.reply || m.link) && 'px-2')}>
                      <Linkified text={m.body} />
                    </div>
                  )}
                </BubbleContent>
              )}
              {m.failed && (
                <span
                  aria-hidden="true"
                  className="absolute top-1/2 right-full mr-2 flex size-[22px] -translate-y-1/2 items-center justify-center rounded-full bg-danger text-sm leading-4 font-extrabold text-white"
                >
                  !
                </span>
              )}
              {m.seq !== null && !readOnly && (
                <MessageActions
                  message={m}
                  mine={mine}
                  uid={uid}
                  editable={editable}
                  onReact={react}
                  onReply={() => onMode({ t: 'reply', message: m })}
                  onEdit={() => onMode({ t: 'edit', message: m })}
                  onDelete={onDelete}
                />
              )}
            </Bubble>
          )}
          {!m.deleted && <Reactions message={m} mine={mine} uid={uid} onReact={readOnly ? undefined : react} />}
          {showStatus && <Status message={m} read={receipt} />}
          {!showStatus && !m.deleted && m.edited && <MessageFooter>Edited</MessageFooter>}
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
}

const HOUR = 60 * 60_000

/** A new day, or an hour's quiet: the chat shows the time between them, as iMessage does. */
const apartInTime = (a: LocalMessage, b: LocalMessage) => day(a.ts) !== day(b.ts) || b.ts - a.ts > HOUR

function onVisibility(listener: () => void) {
  document.addEventListener('visibilitychange', listener)

  return () => document.removeEventListener('visibilitychange', listener)
}

/**
 * Consecutive messages from one sender with no time separator between them, so they stack as a group. Group events
 * in a row, whoever made them, form one run too.
 */
function runs(messages: LocalMessage[]) {
  const out: LocalMessage[][] = []

  for (const m of messages) {
    const run = out.at(-1)
    const last = run?.at(-1)
    const together = last?.kind === m.kind && (m.kind === 'system' || last.sender === m.sender)

    if (run && last && together && !apartInTime(last, m)) run.push(m)
    else out.push([m])
  }

  return out
}

/** Corners that touch a neighbour in the same group shrink; a lone bubble keeps a tail at the bottom. */
function corners(mine: boolean, first: boolean, last: boolean) {
  const top = !first && (mine ? 'rounded-tr-[6px]' : 'rounded-tl-[6px]')
  const bottom = (!last || first) && (mine ? 'rounded-br-[6px]' : 'rounded-bl-[6px]')

  return cn(top, bottom)
}

/** Delivery state under a message of yours (Paper: "Offline & delivery"). */
function Status({ message, read }: { message: LocalMessage; read: ReactNode }) {
  const queryClient = useQueryClient()
  const connection = useConnection()

  if (message.failed)
    return (
      <MessageFooter className="gap-2.5">
        <span className="font-semibold text-danger">Not sent</span>
        <button
          type="button"
          onClick={() => retryMessage(queryClient, message)}
          className="flex items-center gap-1 rounded-full border-[1.5px] border-ink bg-paper px-2.5 py-[3px] font-semibold text-ink transition-colors hover:border-black hover:bg-sun hover:text-black"
        >
          <RotateCcwIcon className="size-3" strokeWidth={2.75} aria-hidden="true" />
          Retry
        </button>
        <button
          type="button"
          onClick={() => discardMessage(queryClient, message)}
          className="px-1 py-[3px] font-semibold transition-colors hover:text-ink"
        >
          Delete
        </button>
      </MessageFooter>
    )

  if (message.seq === null && connection !== 'online')
    return (
      <MessageFooter className="gap-[5px]">
        <ClockIcon className="size-[13px]" strokeWidth={2.5} aria-hidden="true" />
        Waiting for network
      </MessageFooter>
    )

  return (
    <MessageFooter>
      {message.edited && 'Edited · '}
      {message.seq === null ? 'Sending…' : (read ?? `Sent ${formatTime(message.ts)}`)}
    </MessageFooter>
  )
}

/** Loads the previous page when the user scrolls to the top: from the local copy if it has it, else the server. */
function LoadOlder({ chatId, messages }: { chatId: string; messages: Stored[] }) {
  const queryClient = useQueryClient()
  const connection = useConnection()
  const oldest = messages[0]?.seq
  // Where an empty page said this user's history starts: the chat's first entry, or the one that added them.
  const [start, setStart] = useState<number>()
  const hasOlder = oldest !== undefined && oldest > 1 && oldest !== start

  const load = useMutation({
    mutationFn: async (before: number) => {
      const local = await cachedOlder(chatId, before, PAGE)

      if (local.length) return local
      const uid = currentUid()
      const page = await api<Stored[]>(`/chats/${chatId}/messages?before=${before}`)
      checkAccount(uid)
      void saveMessages(chatId, page)

      return page
    },
    // A few tries, then it waits for the connection to come back rather than asking again while the line stays put.
    retry: 2,
    onSuccess: (page, before) => {
      if (!page.length) setStart(before)
      load.reset()
      upsertMessages(queryClient, chatId, page)
    },
  })

  // Coming back online tries again by itself; while online, failing stays failed until Retry, rather than looping.
  const was = useRef(connection)
  useEffect(() => {
    if (was.current !== 'online' && connection === 'online' && load.isError) load.reset()
    was.current = connection
  }, [connection, load])

  // Loads when this line at the top of the list is actually on screen, not merely before the scroller has measured.
  const [onScreen, setOnScreen] = useState(false)

  const sentinel = useCallback((el: HTMLElement | null) => {
    if (!el) return
    const observer = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting))
    observer.observe(el)

    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (onScreen && hasOlder && load.isIdle) load.mutate(oldest)
  }, [onScreen, hasOlder, oldest, load])

  if (!hasOlder) return null

  // Paper: "Offline & delivery". Retry clears the error; the sentinel is still on screen, so the effect loads again.
  return (
    <div
      ref={sentinel}
      className="flex items-center justify-center gap-2.5 py-2 text-xs font-medium text-muted-foreground"
    >
      {load.isError ? (
        <>
          Couldn't load older messages
          <button
            type="button"
            onClick={() => load.reset()}
            className="flex items-center gap-1 rounded-full border-[1.5px] border-ink bg-paper px-2.5 py-[3px] font-semibold text-ink transition-colors hover:border-black hover:bg-sun hover:text-black"
          >
            <RotateCcwIcon className="size-3" strokeWidth={2.75} aria-hidden="true" />
            Retry
          </button>
        </>
      ) : (
        'Loading…'
      )}
    </div>
  )
}
