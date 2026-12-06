# Skills

Each folder here is one skill: a `SKILL.md` that explains how to do one kind
of task well, plus any scripts and references it uses. In Agentic mode the AI
is told about this folder: when a task fits a skill, it reads that skill's
`SKILL.md` first and follows it.

Add your own skill by making a folder with a `SKILL.md` in it. The
`skill-creator` skill explains how.

## Skills that come with WebLLM

| Skill | What it is for |
| --- | --- |
| `docx` | Create, read and edit Word documents |
| `xlsx` | Create, read and edit spreadsheets |
| `pptx` | Create, read and edit PowerPoint decks |
| `pdf` | Read, fill, merge, split and create PDF files |
| `frontend-design` | Distinctive, deliberate visual design for web UIs |
| `webapp-testing` | Test local web apps with Playwright |
| `mcp-builder` | Build MCP servers |
| `skill-creator` | Write and improve skills |

## Source and license

These skills are copied unchanged from Anthropic's public skills repository,
<https://github.com/anthropics/skills> (commit
`c82f95bc9d46711013adb11f692bcd915f559ce0`, December 2026). Each is licensed
under the Apache License 2.0; its folder keeps its `LICENSE.txt`.

WebLLM copies these folders into `~/.WebLLM/skills` when a file is missing
there. It does not overwrite a file that is already there, so your changes
stay.
