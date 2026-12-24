# Project Rules for Agents

## Rule 1: Zero Unasked-For Features (Hard Rule)

**Never add any feature, button, toggle, setting, simulator/practice mode, fake/seeded data, extra UI readout, custom data concept, or developer/test-mode hook that the user did not explicitly ask for.**

Even if something seems helpful — for demoing, accessibility, fallbacks, debug convenience, or visual polish — **do not build it without asking the user first and getting an explicit "yes."**

Before adding anything new:
1. Check whether the user explicitly asked for it.
2. If not, stop and ask in plain English before writing the code.

See [docs/mvp-scope.md](docs/mvp-scope.md) for the list of 25 extras that were audited and removed so none of them are reintroduced.

## Core Product Constraints (Only What Was Requested)

- **Zero icons and zero ambiguous slang.** Use plain, literal everyday English readable by someone under 90 who predates computers and email (e.g., "Take a Picture," not "Post").
- **Completely silent and slow.** No AI voice, no audio, no flashing UI, and nothing that disappears or times out before the user finishes reading.
- **Never rank or mention resale value / dollar price.** Rank strictly by Coolness Points (1–100): age and authenticity first, conversation spark second, historical story third.
- **Hands-free single-item camera lock-on.** Do not require pressing a button for a single item; show a bounding box and pointer arrow. Show large cropped picture cards only when multiple items share the frame.
- **Zero neighbor peeking.** Google Sign-In + 6-digit house code + 150-meter GPS check are required to join and scan; houses are never searchable by street address.
