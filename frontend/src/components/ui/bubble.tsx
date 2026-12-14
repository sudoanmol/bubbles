import type { ComponentProps } from 'react'

import { cn } from '@/lib/cn'

const variants = {
  // Someone else's message: white with a hairline.
  incoming: '*:data-[slot=bubble-content]:border-line *:data-[slot=bubble-content]:bg-paper',
  // Your message: cobalt.
  outgoing: '*:data-[slot=bubble-content]:bg-cobalt *:data-[slot=bubble-content]:text-white',
}

function Bubble({
  variant = 'incoming',
  align = 'start',
  className,
  ...props
}: ComponentProps<'div'> & { variant?: keyof typeof variants; align?: 'start' | 'end' }) {
  return (
    <div
      data-slot="bubble"
      data-variant={variant}
      data-align={align}
      className={cn(
        'group/bubble relative flex w-fit max-w-[min(80%,460px)] min-w-0 flex-col gap-1 group-data-[align=end]/message:self-end data-[align=end]:self-end',
        variants[variant],
        className
      )}
      {...props}
    />
  )
}

function BubbleContent({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="bubble-content"
      className={cn(
        'max-w-full min-w-0 overflow-hidden rounded-bubble border-[1.5px] border-transparent text-base leading-[22px] wrap-break-word whitespace-pre-wrap group-data-[align=end]/bubble:self-end',
        className
      )}
      {...props}
    />
  )
}

export { Bubble, BubbleContent }
