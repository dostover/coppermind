"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { extractErrorMessage } from "@/lib/fetchError";

// "Keep this one" on the compare screen: moves the other versions to Trash
// (the same recoverable soft delete as a note's own Move to Trash).
export function KeepVersionButton({ keepId, discardIds }: { keepId: string; discardIds: string[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function keep() {
    const n = discardIds.length;
    if (!window.confirm(`Keep this version and move the other ${n === 1 ? "one" : n} to Trash? You can restore them from Trash.`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      for (const id of discardIds) {
        const res = await fetch(`/api/notes/${id}`, { method: "DELETE" });
        if (!res.ok) throw new Error(await extractErrorMessage(res, "Couldn't move a version to Trash."));
      }
      router.push(`/notes/${keepId}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't move a version to Trash.");
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="button" onClick={keep} disabled={busy}>
        {busy ? "Moving the others to Trash…" : "Keep this one"}
      </button>
      {error && (
        <p className="toast error" role="alert">
          ⚠ {error}
        </p>
      )}
    </>
  );
}
