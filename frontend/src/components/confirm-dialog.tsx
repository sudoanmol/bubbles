import { useMutation } from '@tanstack/react-query'
import { useEffect, useId, useRef, type ReactNode } from 'react'

import { FormError } from '@/components/form-error'
import { Button } from '@/components/ui/button'

export type ConfirmDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description: ReactNode
  /** The destructive button's label, naming what it does ("Delete for everyone"). */
  action: string
  onConfirm: () => void | Promise<void>
}

/**
 * Asks before a destructive action, in place of the browser's confirm(). `onConfirm` may be async: the dialog stays
 * open while it runs and shows its error if it fails, and closes once it succeeds. A native modal `<dialog>`, so it
 * opens at once with no code to download.
 */
export function ConfirmDialog({ open, onOpenChange, title, description, action, onConfirm }: ConfirmDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const run = useMutation({ mutationFn: async () => onConfirm(), onSuccess: () => onOpenChange(false) })

  useEffect(() => {
    const dialog = ref.current

    if (!dialog) return

    if (open && !dialog.open) dialog.showModal()

    if (!open && dialog.open) dialog.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      // Esc is the only way out besides the buttons: no outside click, as an alert should not be dismissed by accident.
      onCancel={(e) => run.isPending && e.preventDefault()}
      // This dialog can sit inside another one (Base UI), which closes on any Escape that reaches the document.
      onKeyDown={(e) => e.key === 'Escape' && e.stopPropagation()}
      onClose={() => {
        run.reset()

        if (open) onOpenChange(false)
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-[420px] scale-95 flex-col gap-3 rounded-[18px] border-2 border-ink bg-paper p-5 text-ink opacity-0 shadow-[4px_4px_0_var(--color-ink)] transition-[opacity,scale,display,overlay] transition-discrete duration-100 outline-none backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-black/10 backdrop:opacity-0 backdrop:backdrop-blur-xs backdrop:transition-[opacity,display,overlay] backdrop:transition-discrete backdrop:duration-100 open:flex open:scale-100 open:opacity-100 open:backdrop:opacity-100 dark:backdrop:bg-black/60 starting:open:scale-95 starting:open:opacity-0 starting:open:backdrop:opacity-0 [&:modal]:overscroll-contain"
    >
      <div className="flex flex-col gap-2 text-left">
        <h1 id={`${id}-title`} className="font-display text-xl leading-6 font-extrabold tracking-[-0.02em]">
          {title}
        </h1>
        <p id={`${id}-description`} className="text-sm leading-5 text-pretty text-muted-foreground">
          {description}
        </p>
      </div>
      <FormError error={run.error} />
      <div className="flex justify-end gap-2.5 pt-1">
        <Button variant="outline" size="md" disabled={run.isPending} autoFocus onClick={() => ref.current?.close()}>
          Cancel
        </Button>
        <Button
          variant="danger"
          size="md"
          disabled={run.isPending}
          onClick={() => {
            run.mutate()
            // Both buttons disable while it runs, which would drop focus to the page, and Esc with it. Keep it here.
            ref.current?.focus()
          }}
        >
          {action}
        </Button>
      </div>
    </dialog>
  )
}
