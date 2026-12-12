export function Logo({ size = 'md' }: { size?: 'md' | 'lg' }) {
  const lg = size === 'lg'

  return (
    <div className="flex items-center gap-2.5">
      {/* The large mark is the wordmark's color: black on the sun panel, ink on the page. */}
      <div
        className={
          lg
            ? 'size-9 rounded-[18px_18px_18px_4px] bg-current'
            : 'size-[30px] rounded-[15px_15px_15px_4px] border-2 border-black bg-sun'
        }
      />
      <span className={`font-display font-extrabold tracking-[-0.03em] ${lg ? 'text-[26px]' : 'text-[22px]'}`}>
        bubbles
      </span>
    </div>
  )
}
