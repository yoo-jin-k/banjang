import type { ComponentProps } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-[13px] font-semibold transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4',
  {
    variants: {
      variant: {
        default: 'bg-primary text-baseplate hover:bg-primary/90',
        outline: 'border bg-raised text-ink hover:border-muted',
        ghost: 'text-muted hover:bg-raised hover:text-ink',
        destructive: 'border border-failure/40 text-failure hover:bg-failure/10',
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
