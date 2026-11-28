import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

interface PersonaOption {
  id: string;
  label: string;
}

const PREFERENCE_KEY = "pi-web:newSessionPersonaId";

function readPreference() {
  try {
    return window.localStorage.getItem(PREFERENCE_KEY) || null;
  } catch {
    return null;
  }
}

function savePreference(id: string | null) {
  try {
    if (id) window.localStorage.setItem(PREFERENCE_KEY, id);
    else window.localStorage.removeItem(PREFERENCE_KEY);
  } catch {
    // Storage is optional; the current composer still has its own selection.
  }
}

export function useProjectPersonas(cwd: string | null, isNew: boolean) {
  // Distinguish separate visits to the same cwd as well as different directories.
  const scope = useMemo(() => ({ cwd, isNew }), [cwd, isNew]);
  type Selection = { scope: typeof scope; options: PersonaOption[]; id: string | null };
  const [selection, setSelection] = useState<Selection | null>(null);
  const confirmed = useRef<Selection | null>(null);

  // Invalidate the old choice at the commit that switches cwd, before any
  // click can create a session and before a late response can save a choice.
  useLayoutEffect(() => {
    if (!scope.cwd) return;
    const controller = new AbortController();
    const { signal } = controller;
    fetch(`/api/agent/personas?cwd=${encodeURIComponent(scope.cwd)}`, { signal })
      .then((res) => res.ok ? res.json() : null)
      .then((data: { personas: PersonaOption[] } | null) => {
        if (signal.aborted || !Array.isArray(data?.personas)) return;
        const options = data.personas;
        const preferred = readPreference();
        const id = options.some((option) => option.id === preferred) ? preferred : null;
        // A history panel only configures the next new session on explicit choice.
        if (scope.isNew && preferred && !id) savePreference(null);
        const next = { scope, options, id };
        confirmed.current = next;
        setSelection(next);
      })
      .catch(() => {
        // Leave the list unconfirmed on failure; no persona can be sent for it.
      });
    return () => {
      controller.abort();
      confirmed.current = null;
    };
  }, [scope]);

  const setNewSessionPersona = useCallback((id: string | null) => {
    const current = confirmed.current;
    if (current?.scope !== scope || (id !== null && !current.options.some((option) => option.id === id))) return;
    const next = { ...current, id };
    confirmed.current = next;
    setSelection(next);
    savePreference(id);
  }, [scope]);

  const getNewSessionPersonaId = useCallback((targetCwd: string) => {
    const current = confirmed.current;
    return current?.scope === scope && scope.cwd === targetCwd ? current.id : null;
  }, [scope]);

  const current = selection?.scope === scope ? selection : null;
  return {
    personaOptions: current?.options ?? null,
    newSessionPersonaId: current?.id ?? null,
    setNewSessionPersona,
    getNewSessionPersonaId,
  };
}
