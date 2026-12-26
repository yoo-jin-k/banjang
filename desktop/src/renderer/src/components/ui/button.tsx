import type { ComponentProps } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-full text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:bg-raised disabled:text-muted disabled:border-line [&_svg]:size-4',
  {
    variants: {
      variant: {
        default: 'bg-ink text-panel enabled:hover:bg-primary',
        outline: 'border bg-panel text-ink enabled:hover:bg-raised enabled:hover:border-muted aria-pressed:border-primary aria-pressed:bg-raised',
        ghost: 'bg-transparent text-muted enabled:hover:bg-raised enabled:hover:text-ink',
        destructive: 'border border-failure bg-panel text-failure enabled:hover:bg-raised',
      },
      size: { default: 'px-3 h-8', sm: 'px-2 h-7', icon: 'size-8' },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)
export function Button({
  variant,
  size,
  className,
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants>) {
  return (
    <button
      data-slot="button"
      className={twMerge(clsx(buttonVariants({ variant, size }), className))}
      {...props}
    />
  )
}
