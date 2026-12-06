---
name: latex-copy
description: Open the LaTeX Formula Copy side panel to click-to-copy clean LaTeX formulas from Antigravity chat outputs and markdown artifacts. Use whenever the user asks to copy math formulas, open the formula copier panel, extract LaTeX from the chat, or avoid broken copy-paste formatting on rendered KaTeX formulas.
---

# LaTeX Formula Copy (`latex-copy`)

This plugin provides an Auxiliary Side Pane UI (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) that automatically watches the active Antigravity conversation's transcript and markdown artifacts, extracts every LaTeX math expression, renders it with KaTeX, and lets the user **click any formula to copy clean LaTeX** directly to the clipboard.

## When to surface the panel pill

When the user asks to copy formulas, inspect LaTeX source from chat responses, or open the LaTeX formula copier, emit a single clickable `sidecar://` pill so they can open or toggle the panel immediately:

```markdown
[LaTeX 公式复制](sidecar://latex-copy/formula_panel/ui.html)
```

## Features to mention briefly if asked

- **Automatic real-time sync**: Watches the current conversation's `transcript_full.jsonl` / `transcript.jsonl` and updates via Server-Sent Events as soon as new formulas are generated.
- **Click-to-copy**: Clicking any rendered formula card immediately copies clean raw LaTeX (or `$...$` / `$$...$$` / `\(...\)` / `\[...\]` according to the selected format pill).
- **Zero formatting corruption**: Reads the exact source LaTeX written by the model rather than scraped KaTeX DOM text.
- **Artifacts tab**: Also lets the user browse and click-copy formulas from markdown `.md` artifacts in the same conversation.
