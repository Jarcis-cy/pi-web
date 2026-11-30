"use client";

import { useState, type FormEvent } from "react";

export default function HumanInputPage() {
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");

  async function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !code.trim()) return;
    setPending(true);
    setStatus("");
    try {
      const response = await fetch("/api/human-input/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim() }),
      });
      if (!response.ok) {
        setStatus(`Pairing failed (HTTP ${response.status}). Check the code and try again. Chat remains available.`);
        return;
      }
      const result = await response.json();
      if (result?.ok !== true) throw new Error("Invalid response");
      setCode("");
      setStatus("Pairing complete. You can return to chat.");
    } catch {
      setStatus("Pairing failed. Please try again. Chat remains available.");
    } finally {
      setPending(false);
    }
  }

  return (
    <main style={{ maxWidth: 480, margin: "3rem auto", padding: "0 1rem" }}>
      <h1>Pair this browser</h1>
      <p>Enter the temporary pairing code to identify messages sent from this browser.</p>
      <form onSubmit={pair}>
        <label htmlFor="pair-code">Pairing code</label>{" "}
        <input type="password" id="pair-code" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" required />{" "}
        <button type="submit" disabled={pending}>{pending ? "Pairing…" : "Pair"}</button>
      </form>
      <p role="status" aria-live="polite">{status}</p>
      <a href="/">Return to chat</a>
    </main>
  );
}
