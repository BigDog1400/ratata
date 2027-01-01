import * as Popover from '@radix-ui/react-popover'
import type { ComponentProps } from 'react'

export const PopoverRoot = Popover.Root
export const PopoverTrigger = Popover.Trigger
export const PopoverClose = Popover.Close

export function PopoverContent({
  className = '',
  align = 'end',
  ...props
}: ComponentProps<typeof Popover.Content>) {
  return (
    <Popover.Portal>
      <Popover.Content
        align={align}
        sideOffset={6}
        collisionPadding={10}
        className={`rt-popover rt-scrollbar z-[60] max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-20px)] overflow-y-auto overscroll-contain p-1.5 ${className}`}
        {...props}
      />
    </Popover.Portal>
  )
}
