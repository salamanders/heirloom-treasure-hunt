# Project Rules for Agents

## Rule 1: Zero Unasked-For Features (Hard Rule)

**Never add any feature, button, toggle, setting, simulator/practice mode, fake/seeded data, extra UI readout, custom data concept, or developer/test-mode hook that the user did not explicitly ask for.**

Even if something seems helpful — for demoing, accessibility, fallbacks, debug convenience, or visual polish — **do not build it without asking the user first and getting an explicit "yes."**

Before adding anything new:
1. Check whether the user explicitly asked for it.
2. If not, stop and ask in plain English before writing the code.

See [docs/mvp-scope.md](docs/mvp-scope.md) for the list of 25 extras that were audited and removed so none of them are reintroduced.

## Rule 2: Standard Defaults Only — No Custom Plumbing Without a Strong Reason (Hard Rule)

**Always use standard, out-of-the-box library and platform APIs with their default configuration.** There has to be a heck of a good, verified reason before writing anything custom.

- Do **not** invent custom wrappers, user-agent sniffing, runtime config overrides, custom `sessionStorage`/`localStorage` state machines, or non-standard workarounds when a standard SDK or browser primitive exists.
- If you believe a custom workaround is genuinely unavoidable, **stop first**, explain in plain English why the standard approach fails, and get explicit user approval before writing custom code.

## Rule 3: Ultra-Short Phone-Friendly Replies (Hard Rule)

- **Assume the user is on a small phone screen.** No novels, no walls of text.
- **Lead with the verdict in one line** (e.g., "Not worth doing right now" or "Yes, quick win").
- **2–4 short lines or bullets max by default.** Give the "should we?" answer first; save step-by-step manuals until the user says "do it" or asks how.

## Rule 4: Always Push After Committing (Hard Rule)

- **Whenever you commit changes, always push them to GitHub (`origin`) immediately.** Never leave unpushed commits sitting locally where archiving a thread loses them.
- If a push fails, tell the user clearly why so no work is silently left behind.

## Rule 5: Own the UX & Technical Design — Don't Quiz the User (Hard Rule)

- **The user defines the goals, feeling, reference clips, and magic; you figure out how to make it happen.** Do not rush the user through multiple-choice questionnaires or ask them to make abstract UI/engineering decisions in text.
- If a UX nuance genuinely needs to be felt, show a compact playable mockup rather than asking abstract prose questions about buttons.

## Core Product Constraints (Only What Was Requested)

- **Assume bad vision, bad hearing, didn't read the prompt, and not good with phones.** Keep it effortless and fun in ways only possible with multimodal AI (AI knowing where hidden hints live on an object, and AI doing deep historical research).
- **Zero icons and zero ambiguous slang.** Use plain, literal everyday English readable by someone under 90 who predates computers and email (e.g., "History List," not cryptic symbols or jargon).
- **Intent-oriented buttons (1–3 words, never vague).** Every button label must tell the user *why* they would tap it (its real outcome or destination) — never computer words like "window", "Close", or "Cancel" (e.g., "Back to List", "Back to Camera", "Add Photos", "Sign In"). Specific restrictions that help the user act accurately (like "Choose Up to 20") are good and should stay concrete.
- **Completely silent and slow.** No AI voice, no audio, no flashing UI, and nothing that disappears or times out before the user finishes reading.
- **Never rank or mention resale value / dollar price, and never show numeric ranking points text in the UI.** Rank internally by `historyScore` (1–100: age and authenticity first, conversation spark second, historical story third), and display only `#1`, `#2`, `#3` inline with the item's title.
- **Zero mode traps — "Free Guy Magic Glasses" Exploring <-> Focusing:**
  - **Never rip off the live camera** during room/shelf/junk-drawer exploration or trap the user in a frozen modal/mode where pointing at the next item stops working if they didn't read the prompt.
  - **Exploring (wide / multiple items / junk drawer):** Keep the live camera open with floating world callouts anchored on items simultaneously — unexplored items beckon (lean closer hands-free or touch a floating tag), researching items show live status, and finished items float `#1`, `#2`, etc. inline with their title right on the object. Already-captured items never hijack focus from unfound items beside them.
  - **Focusing (leaning close / holding up one item) with no camera-shake amnesia:** Auto-capture `#1`, show crisp captured-still thumbnail(s) (`#1`, `#2`, ...) in the bottom bar so the user sees the exact high-quality frames AI received, start background research immediately, and coach where to look for clues (e.g., flipping for an underside stamp). Hand shake while lifting/flipping an object must never drop active focus; `gemini-helium` compares the active item's reference frame against the next steady view to attach underside/closer shots automatically, while pulling back wide or pointing at another object glides straight back to Exploring with zero mandatory buttons.
  - **Automatic cluster hero photo:** `gemini-4-neon` receives the item's photo cluster in one call and picks `bestHeroPhotoIndex` (clearest full-item cover photo) automatically while keeping underside/detail stamps in `additionalPhotos`.
- **Zero neighbor peeking.** Google Sign-In + 6-digit house code + 150-meter GPS check are required to join and scan; houses are never searchable by street address.
