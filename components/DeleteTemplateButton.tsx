"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type ErrorEnvelope = { error?: { message?: string } };

/** Delete behind an inline confirmation; errors render where the action happened. */
export function DeleteTemplateButton({ id, name }: { id: number; name: string }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function onDelete() {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/templates/${id}`, { method: "DELETE" });
      // A 404 means someone else already removed it; the refreshed list shows the same result.
      if (!response.ok && response.status !== 404) {
        const body = (await response.json().catch(() => ({}))) as ErrorEnvelope;
        setMessage(body.error?.message ?? "The template could not be deleted.");
        return;
      }
      setConfirming(false);
      router.refresh();
    } catch {
      setMessage("The request could not be sent. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label={`Delete template ${name}`}
        className="rounded-card border border-border px-3 py-1 text-danger hover:border-danger"
      >
        Delete
      </button>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={`Delete ${name}?`}>
      <span className="text-muted">Delete &ldquo;{name}&rdquo;?</span>
      <button
        type="button"
        onClick={onDelete}
        disabled={busy}
        className="rounded-card bg-danger px-3 py-1 font-medium text-white disabled:opacity-60"
      >
        {busy ? "Deleting..." : "Delete"}
      </button>
      <button
        type="button"
        onClick={() => {
          setConfirming(false);
          setMessage(null);
        }}
        disabled={busy}
        className="rounded-card border border-border px-3 py-1 disabled:opacity-60"
      >
        Keep
      </button>
      {message !== null && (
        <p role="alert" className="w-full text-danger">
          {message}
        </p>
      )}
    </div>
  );
}
