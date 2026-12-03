"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useId, useState, useTransition } from "react";

import { Button, Label, RadioGroup, RadioGroupItem } from "@sicap/ui";

import { CONTACT_MESSAGE_MAX, type LimitKind } from "@/lib/limit-screen";

const ERROR_TEXT = "text-sm text-red-700 dark:text-red-400";

/** Asks for the monthly tranche, then reloads the route so the content that was cut off shows. */
export function ConfirmButton({ kind, scope }: { kind: LimitKind; scope: string | null }) {
  const router = useRouter();
  const [sending, setSending] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [failed, setFailed] = useState(false);

  async function confirm() {
    setSending(true);
    setFailed(false);
    try {
      const res = await fetch("/api/limits/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(scope ? { kind, scope } : { kind }),
      });
      if (!res.ok) {
        throw new Error(`status ${res.status}`);
      }
      // A grant made elsewhere a moment earlier also comes back as `granted: false`. The refresh
      // shows the content or the screen without the button, whichever is true now.
      startRefresh(() => router.refresh());
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  }

  const busy = sending || refreshing;
  return (
    <div className="space-y-2">
      <Button
        type="button"
        onClick={confirm}
        disabled={busy}
        aria-busy={busy}
        className="h-auto min-h-10 whitespace-normal text-left"
      >
        Confirm că nu sunt robot și că nu folosesc datele în scop comercial
      </Button>
      <p aria-live="polite" className={ERROR_TEXT}>
        {failed ? "Nu am putut înregistra confirmarea. Încearcă din nou." : ""}
      </p>
    </div>
  );
}

const PURPOSES = [
  { value: "press", label: "Presă, ONG sau cercetare" },
  { value: "business", label: "Am nevoie de date pentru firma mea" },
] as const;

type ContactState = "idle" | "sending" | "sent" | "error" | "busy" | "purpose" | "message";

const STATUS: Record<ContactState, string> = {
  idle: "",
  sending: "",
  sent: "Mulțumim. Îți răspundem pe e-mail.",
  error: "Mesajul nu a fost trimis. Încearcă din nou sau scrie-ne la contact@sicap.ai.",
  busy: "Ai trimis deja mai multe mesaje azi. Încearcă din nou mâine.",
  purpose: "Alege la ce folosești datele.",
  message: "Scrie pe scurt la ce folosești datele.",
};

/** Sends a short note about how the account uses the data to `POST /api/limits/contact`. */
export function ContactForm({ kind }: { kind: LimitKind }) {
  const id = useId();
  const [purpose, setPurpose] = useState("");
  const [message, setMessage] = useState("");
  const [state, setState] = useState<ContactState>("idle");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!purpose) {
      setState("purpose");
      return;
    }
    if (!message.trim()) {
      setState("message");
      return;
    }
    setState("sending");
    try {
      const res = await fetch("/api/limits/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, purpose, message }),
      });
      setState(res.ok ? "sent" : res.status === 429 ? "busy" : "error");
    } catch {
      setState("error");
    }
  }

  // The live region stays mounted while the form gives way to the thank-you line, so screen
  // readers announce both the errors and the success.
  return (
    <div className="space-y-4 border-t pt-6">
      {state !== "sent" && (
        <form onSubmit={submit} className="space-y-4" aria-describedby={`${id}-status`}>
          <div className="space-y-3">
            <p id={`${id}-purpose`} className="font-medium">
              Pentru ce folosești datele?
            </p>
            <RadioGroup
              aria-labelledby={`${id}-purpose`}
              value={purpose}
              onValueChange={setPurpose}
              required
            >
              {PURPOSES.map((option) => (
                <div key={option.value} className="flex items-center gap-2">
                  <RadioGroupItem value={option.value} id={`${id}-${option.value}`} />
                  <Label htmlFor={`${id}-${option.value}`} className="font-normal">
                    {option.label}
                  </Label>
                </div>
              ))}
            </RadioGroup>
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-message`}>Spune-ne pe scurt la ce folosești datele</Label>
            <textarea
              id={`${id}-message`}
              name="message"
              required
              maxLength={CONTACT_MESSAGE_MAX}
              rows={4}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
          </div>
          <Button type="submit" variant="outline" disabled={state === "sending"}>
            Trimite
          </Button>
        </form>
      )}
      <p id={`${id}-status`} aria-live="polite" className={state === "sent" ? "" : ERROR_TEXT}>
        {STATUS[state]}
      </p>
    </div>
  );
}
