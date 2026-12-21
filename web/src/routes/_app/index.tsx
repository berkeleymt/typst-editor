import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_app/')({
  component: Home,
})

function Home() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <h1 className="text-lg font-semibold">Workspaces</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        No workspaces yet. Each workspace will be one git repository of Typst files.
      </p>
    </main>
  )
}
