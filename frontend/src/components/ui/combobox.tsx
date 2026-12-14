import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { cn } from 'cn'
import { XIcon, CheckIcon } from 'lucide-react'
import type { ComponentPropsWithRef } from 'react'

import { Button } from '@/components/ui/button'

const Combobox = ComboboxPrimitive.Root

/** A search field: `children` (an icon) sit before the text. */
function ComboboxInput({ className, children, ...props }: ComboboxPrimitive.Input.Props) {
  return (
    <label
      className={cn(
        'flex h-[52px] min-w-0 items-center rounded-[14px] border-2 border-wash bg-wash transition-colors focus-within:border-ink focus-within:bg-paper',
        className
      )}
    >
      {children}
      <ComboboxPrimitive.Input
        className="h-full w-full min-w-0 flex-1 bg-transparent pr-3.5 pl-4 text-base outline-none placeholder:text-muted-foreground"
        {...props}
      />
    </label>
  )
}

function ComboboxList({ className, ...props }: ComboboxPrimitive.List.Props) {
  return (
    <ComboboxPrimitive.List
      data-slot="combobox-list"
      className={cn(
        'no-scrollbar max-h-[min(calc(--spacing(72)---spacing(9)),calc(var(--available-height)---spacing(9)))] scroll-py-1 overflow-y-auto overscroll-contain p-1 data-empty:p-0',
        className
      )}
      {...props}
    />
  )
}

function ComboboxItem({ className, children, ...props }: ComboboxPrimitive.Item.Props) {
  return (
    <ComboboxPrimitive.Item
      data-slot="combobox-item"
      className={cn(
        "relative flex w-full cursor-pointer items-center gap-3 rounded-[14px] p-2 pr-12 outline-hidden select-none after:absolute after:right-3 after:size-6 after:rounded-full after:border-2 after:border-dash data-highlighted:bg-wash data-selected:after:hidden data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <ComboboxPrimitive.ItemIndicator
        render={
          <span className="pointer-events-none absolute right-3 flex size-6 items-center justify-center rounded-full bg-black text-sun" />
        }
      >
        <CheckIcon className="pointer-events-none size-3.5" strokeWidth={3.5} />
      </ComboboxPrimitive.ItemIndicator>
    </ComboboxPrimitive.Item>
  )
}

function ComboboxEmpty({ className, ...props }: ComboboxPrimitive.Empty.Props) {
  return (
    <ComboboxPrimitive.Empty
      data-slot="combobox-empty"
      className={cn(
        'hidden w-full justify-center py-2 text-center text-sm text-muted-foreground group-data-empty/combobox-content:flex',
        className
      )}
      {...props}
    />
  )
}

function ComboboxChips({
  className,
  ...props
}: ComponentPropsWithRef<typeof ComboboxPrimitive.Chips> & ComboboxPrimitive.Chips.Props) {
  return (
    <ComboboxPrimitive.Chips
      data-slot="combobox-chips"
      className={cn(
        'flex min-h-[52px] cursor-text flex-wrap items-center gap-1.5 rounded-[14px] border-2 border-wash bg-wash px-3.5 py-2 transition-colors focus-within:border-ink focus-within:bg-paper has-aria-invalid:border-danger has-data-[slot=combobox-chip]:px-2.5',
        className
      )}
      {...props}
    />
  )
}

function ComboboxChip({ className, children, ...props }: ComboboxPrimitive.Chip.Props) {
  return (
    <ComboboxPrimitive.Chip
      data-slot="combobox-chip"
      className={cn(
        'flex h-8 w-fit items-center justify-center gap-1.5 rounded-full border-[1.5px] border-ink bg-paper pr-2 pl-1 text-sm font-semibold whitespace-nowrap text-ink has-disabled:pointer-events-none has-disabled:cursor-not-allowed has-disabled:opacity-50 has-data-[slot=combobox-chip-remove]:pr-1 data-highlighted:bg-sun data-highlighted:text-black',
        className
      )}
      {...props}
    >
      {children}
      <ComboboxPrimitive.ChipRemove
        render={<Button variant="ghost" size="icon-xs" />}
        className="-ml-0.5 text-muted-foreground hover:text-ink"
        data-slot="combobox-chip-remove"
        aria-label="Remove"
      >
        <XIcon className="pointer-events-none" />
      </ComboboxPrimitive.ChipRemove>
    </ComboboxPrimitive.Chip>
  )
}

function ComboboxChipsInput({ className, ...props }: ComboboxPrimitive.Input.Props) {
  return (
    <ComboboxPrimitive.Input
      data-slot="combobox-chip-input"
      className={cn(
        'h-8 min-w-20 flex-1 bg-transparent px-1 text-base outline-none placeholder:text-muted-foreground',
        className
      )}
      {...props}
    />
  )
}

export {
  Combobox,
  ComboboxInput,
  ComboboxList,
  ComboboxItem,
  ComboboxEmpty,
  ComboboxChips,
  ComboboxChip,
  ComboboxChipsInput,
}
