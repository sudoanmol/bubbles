/** An action's error, under the form or dialog that ran it. */
export function FormError({ error }: { error: Error | null }) {
  if (!error) return null

  return (
    <p role="alert" className="rounded-xl bg-danger/10 px-4 py-3 text-sm font-medium text-danger">
      {error.message}
    </p>
  )
}
